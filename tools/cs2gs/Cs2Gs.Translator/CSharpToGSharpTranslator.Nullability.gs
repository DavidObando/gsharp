// <copyright file="CSharpToGSharpTranslator.Nullability.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import CompilationMeasurements = GSharp.Core.CodeAnalysis.Compilation.CompilationMeasurements
import CoreStorageEffects = GSharp.Core.CodeAnalysis.Binding.StatementBinder
import Cs2Gs.CodeModel.Ast
import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator.Analyzers
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import Microsoft.CodeAnalysis.FlowAnalysis
import Microsoft.CodeAnalysis.Operations
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Linq
import System.Runtime.CompilerServices

internal class DelegatePromotionCacheState {
    init() {
        this.DeclaredTypes = ConcurrentDictionary[Compilation, List[INamedTypeSymbol]]()
        this.MethodSignatureGroups = ConcurrentDictionary[string, List[IMethodSymbol]](System.StringComparer.Ordinal)
        this.EventSignatureGroups = ConcurrentDictionary[string, List[IEventSymbol]](System.StringComparer.Ordinal)
        this.MethodParamPromotion = ConcurrentDictionary[string, (Promote bool, Unsupported bool)](
            System.StringComparer.Ordinal
        )
        this.EventPromotion = ConcurrentDictionary[string, (Promote bool, Unsupported bool)](
            System.StringComparer.Ordinal
        )
    }

    prop DeclaredTypes ConcurrentDictionary[Compilation, List[INamedTypeSymbol]] {
        get;
    }

    prop MethodSignatureGroups ConcurrentDictionary[string, List[IMethodSymbol]] {
        get;
    }

    prop EventSignatureGroups ConcurrentDictionary[string, List[IEventSymbol]] {
        get;
    }

    prop MethodParamPromotion ConcurrentDictionary[string, (Promote bool, Unsupported bool)] {
        get;
    }

    prop EventPromotion ConcurrentDictionary[string, (Promote bool, Unsupported bool)] {
        get;
    }
}

partial class CSharpToGSharpTranslator {
    shared {
        private let DelegatePromotionCache ConditionalWeakTable[
            object,
            ConditionalWeakTable[Compilation, DelegatePromotionCacheState]
        ] = ConditionalWeakTable[object, ConditionalWeakTable[Compilation, DelegatePromotionCacheState]]()

        /// Diagnostic ID for a downstream member returning a nullable task
        /// envelope against an independently emitted non-nullable producer
        /// source contract (issue #5964).
        const CrossProjectReturnContractDiagnosticId string = "CS2GS-CROSS-PROJECT-RETURN-CONTRACT"
    }

    private partial class DeclarationVisitor : CSharpSyntaxVisitor[GMember] {
        // Cache the shared declaring-compilation promotion decision for member reads.
        private let declaringRepositoryMemberPromotions Dictionary[ISymbol, bool] = Dictionary[ISymbol, bool](
            SymbolEqualityComparer.Default
        )

        private let nonParamsTypeParameterBounds Dictionary[
            (Call SyntaxNode, ParameterName string, TypeParameterOrdinal int32),
            bool
        ] = Dictionary[(Call SyntaxNode, ParameterName string, TypeParameterOrdinal int32), bool]()

        private var repositorySharedDocumentPaths HashSet[string]?
        private var refStorageSlots Dictionary[ISymbol, Dictionary[int32, RefStorageSlot]]?
        private var frozenRefStorageContracts Dictionary[ISymbol, HashSet[int32]]?
        private var linkedRefStoragePromotions Dictionary[ISymbol, HashSet[int32]] = Dictionary[
            ISymbol,
            HashSet[int32]
        ](SymbolEqualityComparer.Default)

        private class RefStorageCompilationCache {
            var Slots Dictionary[ISymbol, Dictionary[int32, RefStorageSlot]]? = nil
            var FrozenContracts Dictionary[ISymbol, HashSet[int32]]? = nil
            let LinkedPromotions Dictionary[ISymbol, HashSet[int32]] = Dictionary[ISymbol, HashSet[int32]](
                SymbolEqualityComparer.Default
            )
            var ReconciledRepository object? = nil
        }

        private class RefStorageCatalogCache {
            let Published ConditionalWeakTable[CSharpCompilation, RefStorageCompilationCache] =
            ConditionalWeakTable[CSharpCompilation, RefStorageCompilationCache]()
            var Building Dictionary[CSharpCompilation, RefStorageCompilationCache]?
        }

        private func RefStorageCacheFor(compilation CSharpCompilation) RefStorageCompilationCache {
            let catalog = RefStorageCaches.GetOrCreateValue(this.context.CatalogIdentity)
            if catalog.Building is {} building {
                if !building.TryGetValue(compilation, out var entry) {
                    entry = RefStorageCompilationCache()
                    building.Add(compilation, entry)
                }
                return entry
            }
            return catalog.Published.GetOrCreateValue(compilation)
        }

        private class RefStorageSlot {
            let Symbol ISymbol
            let Depth int32
            var Parent RefStorageSlot? = nil
            var EvaluatingArrays bool = false
            let Members List[RefStorageSlot] = List[RefStorageSlot]()

            init(symbol ISymbol, depth int32) {
                this.Symbol = symbol
                this.Depth = depth
                this.Members.Add(this)
            }

            func Root() RefStorageSlot {
                var root = this
                while root.Parent != nil {
                    root = root.Parent!!
                }
                return root
            }
        }

        // Issue #4146 (Copilot review of #4128's fix): lazily-built cache
        // backing `EmittedAssemblyIdentities()` below — see that method for
        // why this exists (avoids an O(n) `RepositoryCompilations`/
        // `SiblingCompilations` scan on every `TargetContractIsFrozenInMetadata`
        // call) and `TargetContractIsFrozenInMetadata` for why identity
        // (not simple-name string) comparison matters.
        private var emittedAssemblyIdentities HashSet[AssemblyIdentity]?

        // Issue #1072: G# follows Kotlin-style nullability, so `nil`-safety is
        // enforced by the static type, not by a `!!`-on-`nil` escape hatch. A C#
        // symbol DECLARED non-nullable (`T`) but defensively compared against
        // `null`, coalesced in local storage, or assigned `null` / `null!` is, in
        // truth, nullable: faithfully it must render `T?` so the `== nil`/`!= nil`
        // guard type-checks and reads honestly (gsc accepts `== nil` on any
        // reference type, BoundBinaryOperator.IsNullCompare, but a non-null
        // declaration would misstate the value; GS0129 survives only for value
        // types and explicitly non-null imported call results). Returns true when <paramref name="symbol"/> is used
        // that way anywhere in <paramref name="scope"/>.
        private func IsUsedAsNullable(symbol ISymbol?, $scope SyntaxNode?) bool {
            if symbol == nil || $scope == nil {
                return false
            }
            let key = (symbol, $scope)
            if this.state.UsedAsNullableCache.TryGetValue(key, out var cached) {
                return cached
            }
            let result = this.ComputeIsUsedAsNullable(symbol, $scope)
            this.state.UsedAsNullableCache[key] = result
            return result
        }

        private func ComputeIsUsedAsNullable(symbol ISymbol?, $scope SyntaxNode?) bool {
            if symbol != nil {
                using let ownerScope = this.context.UseSemanticModelForSymbol($scope!!.SyntaxTree, symbol)
                return ownerScope != nil && ScopeUsesAsNullable(this.context.SemanticModel, symbol, $scope)
            }
            // A source-backed ProjectReference can expose declaration syntax
            // owned by the referenced project's separate compilation. Its
            // whole-program taint result was already checked by the caller;
            // this local syntax scan is valid only for this compilation.
            if !this.context.Compilation.ContainsSyntaxTree($scope!!.SyntaxTree) {
                return false
            }
            if $scope!!.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                using let modelScope = this.context.UseSemanticModelFor($scope!!.SyntaxTree)
                return this.ComputeIsUsedAsNullable(symbol, $scope)
            }
            return ScopeUsesAsNullable(this.context.SemanticModel, symbol, $scope)
        }

        /// Issue #4356 follow-up: resolves a field, property, or method that another
        /// project of this migration run declares — seen here through that
        /// project's reference assembly, or through a compilation reference —
        /// to its SOURCE declaration in that project's own compilation.
        /// @param symbol The member as this compilation binds it.
        /// @param owner The declaring project's compilation.
        /// @param source The declaration in [`owner`](paramref).
        /// @returns True when both were found.
        private func TryGetDeclaringRepositoryMember(
            symbol ISymbol?,
            out owner CSharpCompilation?,
            out source ISymbol?
        ) bool {
            owner = nil
            source = nil
            if !((symbol is IPropertySymbol || symbol is IFieldSymbol || symbol is IMethodSymbol)) ||
                SymbolEqualityComparer.Default.Equals(symbol?.ContainingAssembly, this.context.Compilation.Assembly) {
                return false
            }
            return ObliviousNullabilityAnalyzer.TryGetSourceMember(
                this.context.Compilation,
                symbol,
                out owner,
                out source
            )
        }

        /// Issue #4356 follow-up: whether a field, property, or method that another
        /// project of this run declares is emitted `T?` there, per
        /// (cref:TryGetDeclaringRepositoryMember) and
        /// (cref:DeclaringCompilationPromotes). The answer is a property
        /// of the declaration, so it is cached per original definition: the
        /// forgiveness predicates ask it from many sites.
        /// @param symbol The member as this compilation binds it.
        /// @returns True when the declaring project widens the member.
        private func DeclaringRepositoryMemberPromotes(symbol ISymbol?) bool {
            if !((symbol is IPropertySymbol || symbol is IFieldSymbol || symbol is IMethodSymbol)) {
                return false
            }
            let key = symbol!!.OriginalDefinition
            if !this.declaringRepositoryMemberPromotions.TryGetValue(key, out var promotes) {
                promotes = this.TryGetDeclaringRepositoryMember(symbol, out var owner, out var source) &&
                    this.DeclaringCompilationPromotes(owner, source)
                this.declaringRepositoryMemberPromotions[key] = promotes
            }
            return promotes
        }

        /// Issue #4356 follow-up: the declaration-side promotions of
        /// (cref:ShouldPromoteToNullableReference) that only the
        /// DECLARING project can decide — `[AllowNull]` (#3694), which a
        /// reference assembly's consumer cannot see through
        /// (cref:ObliviousNullabilityAnalyzer.HasAllowNullWriteContract)'s
        /// source-only gate, and the #1072 usage scan, whose evidence lives in
        /// the declaring project's syntax. Asked of that project's own
        /// compilation, the answer is the one its translation emitted. The
        /// other promotions (taint, generated-null, pure forwarding) already
        /// consult every compilation of the run.
        /// @param owner The declaring project's compilation.
        /// @param source The member's declaration in [`owner`](paramref).
        /// @returns True when the declaring project emits the member `T?`.
        private func DeclaringCompilationPromotes(owner CSharpCompilation?, source ISymbol?) bool {
            // The producer's own eligibility gate, applied to the DECLARED type:
            // `source` is the original definition, so a consumer's substituted
            // `Box<string>.Value` is judged as `T Value`, which the producer never
            // widens unless `T` is known to be a reference type.
            let declared = PromotableDeclaredType(source)
            if !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(declared) ||
                declared!!.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                return false
            }
            if source is IMethodSymbol method {
                return ObliviousNullabilityAnalyzer.ReturnContractIsPromoted(owner!!, method)
            }
            if ObliviousNullabilityAnalyzer.HasAllowNullWriteContract(source) {
                return true
            }
            if this.IsDeclaredInRepositorySharedDocument(source) || this.GetNullabilityScope(source) is not{} scope_ ||
                !owner!!.ContainsSyntaxTree(scope_.SyntaxTree) {
                return false
            }
            // The answer depends only on the declaring compilation and the
            // member, so it is cached per compilation for the whole run rather
            // than per consuming document: a test project reads the same few
            // members from thousands of sites.
            return DeclaringUsageScans.GetValue(
                owner!!,
                (_ Compilation) -> ConcurrentDictionary[ISymbol, bool](SymbolEqualityComparer.Default)
            )
                .GetOrAdd(
                source!!,
                (member ISymbol) -> ScopeUsesAsNullable(
                    TranslationContext.GetEffectiveSemanticModel(owner!!, scope_.SyntaxTree),
                    member,
                    scope_
                )
            )
        }

        // Issue #3855: true when <paramref name="parameter"/> is a lambda
        // parameter whose rendered type ANNOTATION is an input to the enclosing
        // call's type-argument inference, so promoting it (#1072) would widen an
        // inferred type ARGUMENT rather than merely describe this one position.
        //
        // The distinction that matters is whether the target type is FIXED:
        //
        //   * fixed target (`Action<string> a = s => { if (s == null) … };`, a
        //     non-generic callee, or a generic callee with EXPLICIT type
        //     arguments) — the annotation only has to be COMPATIBLE with the
        //     target, and widening an input position is contravariance, so a
        //     `(string?) -> R` literal still converts to a `(string) -> R`
        //     target. The promotion is a faithful, local statement about what
        //     this body does with the value, and nothing else observes it.
        //
        //   * inferred target (`xs.Where(d => d != null)`) — the annotation is
        //     not checked against a target, it CHOOSES one. gsc infers
        //     `TSource := T?` from `(d T?) -> …`, so the element type of the
        //     whole chain widens and every downstream member access runs on a
        //     nullable receiver (GS0158 / GS0154). That consequence was never
        //     what #1072 intended.
        //
        // Suppressing the promotion here does not cost the `== nil` guard the
        // promotion existed to make legal: gsc admits `x == nil` / `x != nil`
        // on a bare reference class (BoundBinaryOperator's imported-class and
        // `StructSymbol { IsClass: true }` arms), so `(d T) -> d != nil` binds.
        private func LambdaParameterAnnotationFeedsTypeInference(parameter ParameterSyntax) bool {
            if parameter.FirstAncestorOrSelf[AnonymousFunctionExpressionSyntax]() is not{} lambda {
                return false
            }
            // Only a lambda handed DIRECTLY to a call has its parameter type
            // dictated by that call. Anywhere else (a local's initializer, a
            // return, a collection element) the target type is already fixed.
            var node SyntaxNode? = lambda
            while (node!!.Parent is ParenthesizedExpressionSyntax or CastExpressionSyntax) {
                node = node!!.Parent
            }
            if node!!.Parent is not ArgumentSyntax argument ||
                argument.Parent?.Parent is not InvocationExpressionSyntax invocation {
                return false
            }
            if this.context.GetSymbolInfo(invocation).Symbol is not(IMethodSymbol and {IsGenericMethod: true}) {
                return false
            }
            // Explicit type arguments (`xs.Where<Node>(d => …)`) fix the target
            // before the lambda is ever looked at — nothing is inferred.
            if HasExplicitTypeArguments(invocation.Expression) {
                return false
            }
            let parameterType ITypeSymbol? = (this.context.SemanticModel.GetOperation(argument) as IArgumentOperation)
                ?.Parameter
                ?.OriginalDefinition
                .Type
            if parameterType == nil {
                // The callee could not be resolved to a parameter position. The
                // call IS generic and its type arguments ARE inferred, so the
                // annotation cannot be shown to be inert; suppress.
                return true
            }
            let index = LambdaParameterIndex(lambda, parameter)
            let arrowPosition ITypeSymbol? = DelegateParameterTypeAt(parameterType, index)
            // Fall back to the whole delegate type when the arrow position
            // cannot be isolated: a type-parameter-free delegate parameter
            // (`Func<string, T>`'s input) proves the annotation is inert.
            return MentionsMethodTypeParameter(arrowPosition ?? parameterType)
        }

        private func PromoteIfUsedAsNullable(type GTypeReference?, symbol ISymbol?) GTypeReference? {
            var type = type
            if type == nil {
                return type
            }
            let declaredType ITypeSymbol? = switch symbol {
                case property is IPropertySymbol: property.Type
                case field is IFieldSymbol: field.Type
                case local is ILocalSymbol: local.Type
                case parameter is IParameterSymbol: parameter.Type
                default: default(ITypeSymbol?)
            }
            type = this.PromoteTupleDeclarationIfTainted(type, declaredType, symbol)
            type = this.PromoteObliviousContainerStorage(type, symbol)
            if symbol != nil {
                type = this.PromoteArrayElementIfGeneratedNullElement(type, symbol)
            }
            type = this.PromoteStoredValueContract(type, symbol)
            if type!!.IsNullable {
                return type
            }
            return if this.ShouldPromoteToNullableReference(symbol) {
                MakeNullable(type)
            } else {
                type
            }
        }

        // Issue #3888: a `params T[]` declaration has two distinct nullable
        // positions. The variadic G# spelling drops the array envelope and emits
        // only `...T`, so direct null evidence from EXPANDED arguments must widen
        // that element position without treating a nullable array/carrier as
        // element evidence.
        private func PromoteParamsElementIfUsedAsNullable(
            type GTypeReference?,
            parameter IParameterSymbol,
            elementType ITypeSymbol,
            elementNestedInArrayType bool
        ) GTypeReference? {
            if type == nil ||
                type.IsNullable ||
                !(elementType != nil && elementType.IsReferenceType == true) ||
                elementType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                return type
            }
            if !ObliviousNullabilityAnalyzer.IsParamsElementTainted(
                this.context.Compilation,
                parameter,
                this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            ) &&
                !this.IsWidenedArrayElementStorage(parameter, "0") {
                return type
            }
            return if elementNestedInArrayType && type is ArrayTypeReference array {
                cast[GTypeReference](
                    ArrayTypeReference(MakeNullable(array.ElementType), array.Rank){IsNullable = array.IsNullable}
                )
            } else {
                MakeNullable(type)
            }
        }

        // Issue #2113/#914: method/local-function returns are just another
        // symbol-position declaration sink, so their promote/not-promote answer
        // must come from the shared decision table.
        private func PromoteReturnIfTainted(type GTypeReference?, symbol IMethodSymbol?) GTypeReference? {
            var type = type
            type = this.PromoteObliviousContainerStorage(type, symbol)
            if type != nil && symbol != nil {
                type = this.PromoteArrayElementIfGeneratedNullElement(type, symbol)
            }
            if type == nil || type.IsNullable || symbol == nil {
                return type
            }
            type = this.PromoteArrayReturnElementForNullableSelector(type, symbol)
            return if this.ShouldPromoteToNullableReference(symbol) {
                MakeNullable(type)
            } else {
                type
            }
        }

        private func PromoteArrayReturnElementForNullableSelector(
            type GTypeReference?,
            symbol IMethodSymbol?
        ) GTypeReference? {
            // Issue #4818: the selector's nullable result is the array element
            // contract. Widen that slot instead of asserting each result.
            if !(type is ArrayTypeReference{ElementType: {IsNullable: false} element} array) ||
                symbol!!.ReturnType is not IArrayTypeSymbol returnArray ||
                !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(returnArray.ElementType) ||
                returnArray.ElementType.NullableAnnotation != Microsoft.CodeAnalysis.NullableAnnotation.None ||
                !this.ArrayReturnElementAcceptsNullableSelectorResult(symbol) {
                return type
            }
            return ArrayTypeReference(MakeNullable(element), array.Rank){IsNullable = array.IsNullable}
        }

        // Issue #2421: mirrors PromoteReturnIfTainted's decision for an `async
        // Task<T>` method/lambda/local function, keyed off the UNWRAPPED
        // awaited type T rather than `symbol.ReturnType` (which for such a
        // member is the `Task<T>` ENVELOPE — always a reference type regardless
        // of whether T is a value or reference type). Calling
        // ShouldPromoteToNullableReference directly would use that envelope for
        // its `declared.IsReferenceType` guard, incorrectly bypassing the
        // guard's protection for a value-typed T (e.g. `Task<int>`, whose
        // awaited result must never become `int?`/`Nullable<int>` through this
        // reference-only promotion). The taint MEMBERSHIP check itself is
        // unchanged: it is the same whole-program symbol-keyed decision
        // (`ObliviousNullabilityAnalyzer.IsTainted`) the synchronous path
        // reaches via ShouldPromoteToNullableReference, since
        // SeedMethodLikeReturnTaint already seeds/propagates taint on the
        // method symbol uniformly regardless of its `Task<T>` envelope — only
        // the CONSUMPTION side (this declaration's own rendered return type)
        // was previously never asked the question at all for an async member.
        private func PromoteAwaitedReturnIfTainted(
            type GTypeReference?,
            awaitedType ITypeSymbol,
            symbol ISymbol?
        ) GTypeReference? {
            var type = if symbol is IMethodSymbol method {
                this.PromoteObliviousAwaitedResult(type, awaitedType, method)
            } else {
                type
            }
            if type == nil || type.IsNullable || symbol == nil {
                return type
            }
            return if this.AwaitedReturnIsTainted(awaitedType, symbol) {
                MakeNullable(type)
            } else {
                type
            }
        }

        // The promote/not-promote answer PromoteAwaitedReturnIfTainted applies
        // to an unwrapped return element (an awaited `Task<T>` result, or an
        // iterator's `sequence[T]` element). Issue #4578: a `foreach` over a
        // source iterator call asks this same question, so the loop binding and
        // the iterator's rendered element cannot disagree.
        private func AwaitedReturnIsTainted(awaitedType ITypeSymbol?, symbol ISymbol?) bool {
            if awaitedType == nil || !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(awaitedType) ||
                awaitedType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                return false
            }
            // Issue #4262 follow-up: unlike `ShouldPromoteToNullableReference`
            // (which requires `declared.NullableAnnotation == None` before ever
            // consulting `IsTainted`), this call site had no such guard — so
            // once #4262 widened `IsTainted`'s entry gate to also answer for an
            // ENABLED asking compilation, a genuinely non-nullable, EXPLICITLY
            // annotated async return type (`NullableAnnotation.NotAnnotated`)
            // could be repainted nullable purely from an oblivious SIBLING's own
            // taint evidence (e.g. an oblivious override/interface-implementation
            // returning `null` — #2285's bidirectional interface/override edges
            // link the two compilations' symbols together in exactly this
            // shape). Verified empirically: an oblivious override of an enabled
            // `virtual async Task<string> M()` returning `null` repainted the
            // ENABLED base declaration itself to `Task<string?>`. Only trust
            // `IsTainted` here when `awaitedType` is itself oblivious (`None`) —
            // the same condition the ordinary declaration path already requires.
            return awaitedType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.None &&
                (
                if symbol is IMethodSymbol methodSym {
                    ObliviousNullabilityAnalyzer.IsTainted(
                        this.context.Compilation,
                        methodSym,
                        this.context.SiblingCompilations
                    ) ||
                        (IsGenericTaskLike(methodSym.ReturnType) && this.AsyncReturnPromotedInContainerFlow(methodSym))
                } else {
                    symbol != nil && ObliviousNullabilityAnalyzer.StoredAwaitedResultIsTainted(
                        this.context.Compilation,
                        symbol,
                        this.context.SiblingCompilations
                    )
                }
            )
        }

        private func AsyncReturnPromotedInContainerFlow(method IMethodSymbol) bool {
            let comp = this.context.Compilation
            var flow ObliviousContainerFlow? = nil
            if this.inProgressContainerFlows.TryGetValue(comp, out var inProgress) {
                flow = inProgress
            } else if this.activeContainerFlowCompilations.Count == 0 {
                flow = this.ObliviousContainerFlowState()
            }
            if flow == nil || flow.NullableAwaitedReturns.Count == 0 {
                return false
            }
            let key = flow.Groups?.Find(method.OriginalDefinition) ?? method.OriginalDefinition
            return flow.NullableAwaitedReturns.Contains(key) || flow.NullableAwaitedReturns.Contains(
                method.OriginalDefinition
            )
        }

        // Issue #4578: whether `foreach` iterates a direct call to a source
        // iterator method whose `sequence[T]` element MapReturnType rendered
        // `T?`. G# infers the loop binding from that element, so the binding is
        // nullable even though the C# loop type is a plain oblivious `T`; the
        // body's member accesses and arguments then need the `!!` that
        // NullableForEachBindings supplies (C# would throw at the same
        // dereference). Mirrors MapReturnType's iterator test and asks the same
        // AwaitedReturnIsTainted question, never a separate computation.
        private func ForEachIteratesPromotedSourceIteratorElement(
            forEach ForEachStatementSyntax,
            forEachInfo ForEachStatementInfo
        ) bool {
            if !forEachInfo.ElementConversion.IsIdentity || !forEach.AwaitKeyword.IsKind(SyntaxKind.None) ||
                CSharpToGSharpTranslator.UnwrapParenthesesAndSuppressions(
                forEach.Expression
            ) is not InvocationExpressionSyntax invocation ||
                this.context.GetSymbolInfo(invocation).Symbol is not IMethodSymbol invoked {
                return false
            }
            let method = invoked.OriginalDefinition
            if method.ReturnType is not INamedTypeSymbol enumerable ||
                !enumerable.IsGenericType ||
                enumerable.Name != "IEnumerable" {
                return false
            }
            // ADR-0192: a partial method takes the iterator fact from its
            // implementation part's body, exactly as MapReturnType does. A
            // method another project declares has no body here; that binding is
            // already asserted as an imported oblivious collection element
            // (IsImportedObliviousCollectionElement, ADR-0186 `T!`).
            let bodySource = method.PartialImplementationPart ?? method
            let isIterator = bodySource.DeclaringSyntaxReferences.Any(
                (reference SyntaxReference) -> reference.GetSyntax() is MethodDeclarationSyntax methodDeclaration &&
                    IsIteratorBody(methodDeclaration, this.context.SourceCompilation(bodySource))
            )
            return isIterator && this.AwaitedReturnIsTainted(enumerable.TypeArguments[0], method)
        }

        // Issue #2423: mirrors PromoteAwaitedReturnIfTainted's decision for a
        // NON-async `Task<T>`/`ValueTask<T>`-returning declaration (a C#
        // interface member — interfaces cannot declare `async` members — or a
        // synchronous method that literally returns the envelope). Unlike the
        // async path, there is no `async` keyword here to imply the envelope,
        // so the literal `Task[T]`/`ValueTask[T]` reference from `envelope`
        // must be PRESERVED and only its type ARGUMENT promoted — otherwise an
        // interface declaration and its `async` implementation, once synced by
        // CollectInterfaceMethodEdges, would promote to two structurally
        // different shapes (`Task[T]?` outer-nullable vs `Task[T?]`
        // inner-nullable) that still fail interface-conformance (GS0187).
        private func PromoteTaskEnvelopeReturnIfTainted(
            envelope GTypeReference?,
            awaitedType ITypeSymbol,
            symbol ISymbol?
        ) GTypeReference? {
            if envelope is not NamedTypeReference{TypeArguments: {Count: 1}} named {
                return envelope
            }
            var promotedInner GTypeReference? = this.PromoteTupleDeclarationIfTainted(
                named.TypeArguments[0],
                awaitedType,
                symbol
            )
            promotedInner = this.PromoteAwaitedReturnIfTainted(promotedInner, awaitedType, symbol)
            let promoted = if object.ReferenceEquals(promotedInner, named.TypeArguments[0]) {
                envelope
            } else {
                cast[GTypeReference](
                    NamedTypeReference(named.Name, []GTypeReference{promotedInner!!}){IsNullable = named.IsNullable}
                )
            }
            // MaybeNull describes the declared envelope, independently of its result.
            return if symbol != nil && ObliviousNullabilityAnalyzer.ValueContractIsPromoted(
                this.context.Compilation,
                symbol
            ) &&
                this.ShouldPromoteToNullableReference(symbol) {
                MakeNullable(promoted)
            } else {
                promoted
            }
        }

        private func PromoteStoredValueContract(type GTypeReference?, symbol ISymbol?) GTypeReference? {
            if type != nil && ObliviousNullabilityAnalyzer.SymbolDeclaredType(symbol) is INamedTypeSymbol{
                TypeArguments: {Length: 1}
            } envelope &&
                IsTaskLikeEnvelope(envelope) {
                return this.PromoteTaskEnvelopeReturnIfTainted(type, envelope.TypeArguments[0], symbol)
            }
            return type
        }

        private func StoredValueContractRequiresType(symbol ISymbol?) bool ->
        ObliviousNullabilityAnalyzer.SymbolDeclaredType(symbol) is INamedTypeSymbol{
            TypeArguments: {Length: 1}
        } envelope &&
            IsTaskLikeEnvelope(envelope) &&
            this.AwaitedReturnIsTainted(envelope.TypeArguments[0], symbol)

        // Issue #2469/#2490: tuple leaves are independent declaration sinks.
        // Their evidence lives in ObliviousNullabilityAnalyzer's element-path
        // graph so tuple returns, parameters, locals, fields/properties, nested
        // tuples, async envelopes, and contracts all converge on the same
        // per-position answer.
        private func PromoteTupleDeclarationIfTainted(
            mapped GTypeReference?,
            returnType ITypeSymbol?,
            symbol ISymbol?
        ) GTypeReference? {
            let path = List[int32]()
            // The analyzer keys iterator leaves under the declared envelope.
            // A sequence element (including a synthesized yield local) is a
            // projection of that position, not a new bare-tuple declaration.
            if ObliviousNullabilityAnalyzer.SymbolValueType(symbol) is INamedTypeSymbol{
                TypeArguments: {Length: 1}
            } envelope &&
                SymbolEqualityComparer.Default.Equals(returnType, envelope.TypeArguments[0]) {
                path.Add(0)
            }
            return this.PromoteTupleTypeArguments(mapped, returnType, symbol, path)
        }

        // Constructions retain their initializer evidence, including temporaries.
        // Storage projections map tuple slots before the created type is rendered.
        private func PromoteCreationTupleArguments(
            type GTypeReference?,
            typeSymbol ITypeSymbol?,
            creation ExpressionSyntax
        ) GTypeReference? {
            if type == nil || typeSymbol == nil {
                return type
            }
            let (sink, elementPosition) = this.ResolveArrayStorageSink(creation)
            let prefix = elementPosition
                .Split('.')
                .SkipLast(1)
                .Select((index string) -> int32.Parse(index, CultureInfo.InvariantCulture))
                .ToList()
            let positions = ObliviousNullabilityAnalyzer.NullableTupleConstructionPositions(
                this.context.Compilation,
                creation,
                typeSymbol,
                sink,
                prefix,
                this.context.SemanticModel,
                this.context.SiblingCompilations
            )
            let objectCreation = creation as BaseObjectCreationExpressionSyntax
            let creationSink ISymbol? = if objectCreation != nil {
                ObliviousNullabilityAnalyzer.ResolveCreationTupleSink(objectCreation, this.context.SemanticModel)
            } else {
                default(ISymbol?)
            }
            return this.typeMapper.PromoteTupleTypeArguments(
                type,
                typeSymbol,
                creationSink,
                this.context,
                List[int32](),
                if objectCreation != nil {
                    typeSymbol as INamedTypeSymbol
                } else {
                    default(INamedTypeSymbol?)
                },
                objectCreation,
                positions
            )
        }

        // The declaration a freshly built value flows into: the local/field being
        // initialized, the assignment target, the invoked parameter, or the
        // enclosing member whose return it is. Mirrors the sinks the analyzer's
        // tuple-flow collectors record edges for, so both sides agree on which
        // declaration owns the element key.
        private func ResolveValueSink(value ExpressionSyntax?) ISymbol? {
            var node SyntaxNode? = value
            while true {
                if (
                    node!!.Parent is ParenthesizedExpressionSyntax or CastExpressionSyntax or CheckedExpressionSyntax
                ) ||
                    (
                    node!!.Parent is PostfixUnaryExpressionSyntax suppress && suppress.IsKind(
                        SyntaxKind.SuppressNullableWarningExpression
                    )
                ) {
                    node = node!!.Parent
                    continue
                }
                if node!!.Parent is ConditionalExpressionSyntax conditional &&
                    (conditional.WhenTrue == node || conditional.WhenFalse == node) {
                    node = conditional
                    continue
                }
                if node!!.Parent is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) &&
                    (coalesce.Left == node || coalesce.Right == node) {
                    node = coalesce
                    continue
                }
                if node!!.Parent is SwitchExpressionArmSyntax arm && arm.Expression == node {
                    node = arm.Parent
                    continue
                }
                if node!!.Parent is ArgumentSyntax{Parent: TupleExpressionSyntax tuple} {
                    node = tuple
                    continue
                }
                if node!!.Parent is InitializerExpressionSyntax initializer {
                    node = initializer
                    continue
                }
                if node is InitializerExpressionSyntax &&
                    node.Parent is (
                    BaseObjectCreationExpressionSyntax or
                        ArrayCreationExpressionSyntax or
                        ImplicitArrayCreationExpressionSyntax
                ) {
                    node = node.Parent
                    continue
                }
                if node!!.Parent is ExpressionElementSyntax element {
                    node = element.Parent
                    continue
                }
                break
            }
            switch node!!.Parent {
                case EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax declarator} {
                    return this.context.GetDeclaredSymbol(declarator)
                }
                case EqualsValueClauseSyntax{Parent: PropertyDeclarationSyntax property} {
                    return this.context.GetDeclaredSymbol(property)
                }
                case assignment is AssignmentExpressionSyntax when(
                    assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) || assignment.IsKind(
                        SyntaxKind.CoalesceAssignmentExpression
                    )
                ) &&
                    assignment.Right == node {
                    let assigned = this.context.GetSymbolInfo(assignment.Left).Symbol
                    let symbol ISymbol? = if assigned != nil &&
                        assigned is not IFieldSymbol{ContainingType: {IsTupleType: true}} {
                        assigned
                    } else if ObliviousNullabilityAnalyzer.TryResolveTupleContainerSource(
                        assignment.Left,
                        this.context.SemanticModel,
                        out var containerOwner,
                        out _,
                        out _,
                        unwrapSuppressions: true
                    ) {
                        containerOwner
                    } else {
                        assigned
                    }
                    return if symbol is IDiscardSymbol {
                        default(ISymbol?)
                    } else {
                        symbol
                    }
                }
                case argument is ArgumentSyntax {
                    return this.GetArgumentParameter(argument)
                }
                case returnStatement is ReturnStatementSyntax {
                    return this.context.SemanticModel.GetEnclosingSymbol(returnStatement.SpanStart) as IMethodSymbol
                }
                case yieldStatement is YieldStatementSyntax {
                    return this.context.SemanticModel.GetEnclosingSymbol(yieldStatement.SpanStart) as IMethodSymbol
                }
                case arrow is ArrowExpressionClauseSyntax {
                    return this.context.SemanticModel.GetDeclaredSymbol(arrow.Parent!!)
                }
                default {
                    return nil
                }
            }
        }

        private func PromoteTupleTypeArguments(
            mapped GTypeReference?,
            declaredType ITypeSymbol?,
            symbol ISymbol?,
            path List[int32]
        ) GTypeReference? -> this
            .typeMapper
            .PromoteTupleTypeArguments(mapped, declaredType, symbol, this.context, path)

        // Issue #914: whether <paramref name="expression"/> yields a
        // promoted-nullable value in an oblivious compilation — either a
        // syntactically nullable form (`?.` / `??` / ternary, via
        // <see cref="IsNullableInitializer"/>, which also consults declared BCL
        // annotations) OR a field / property / local / parameter the whole-program
        // taint analysis promoted to `T?`, OR a method / local function whose
        // return the analysis proved null-tainted.
        private func IsNullablePromotedValue(expression ExpressionSyntax?) bool {
            if expression == nil {
                return false
            }
            // Issue #2496: an anonymous function or method group is a callable
            // value, not the value returned when that callable is invoked.
            // Roslyn binds a lambda to a synthesized IMethodSymbol, so asking the
            // oblivious-nullability fixpoint about that symbol can otherwise
            // mistake return-position taint for nullability of the delegate /
            // Expression<TDelegate> object itself. Keep callable-value
            // nullability separate; lambda result contracts are handled at the
            // lambda body seam instead.
            if this.IsCallableValueExpression(expression) {
                return false
            }
            if ObliviousNullabilityAnalyzer.TryGetSynchronousAwaiterTarget(
                expression,
                this.context.SemanticModel,
                out var awaitedTask
            ) {
                return this.AwaitedReceiverValueIsPromotedNullable(awaitedTask!!)
            }
            if Unparenthesize(expression) is Microsoft.CodeAnalysis.CSharp.Syntax.AwaitExpressionSyntax directAwait &&
                this.AwaitedReceiverValueIsPromotedNullable(directAwait.Expression) {
                return true
            }
            if this.IsNullableInitializer(expression) {
                return true
            }
            if ObliviousNullabilityAnalyzer.IsTupleElementTainted(
                this.context.Compilation,
                expression,
                this.context.SemanticModel,
                this.context.SiblingCompilations
            ) {
                return true
            }
            // Issue #3663: a DECONSTRUCTING `foreach` variable aliases a tuple
            // leaf without ever naming it, and G#'s `for (a, b) in items` infers
            // each name from the sequence's element tuple. When #3641's
            // nested-tuple promotion renders that element `T?`, the variable IS
            // a nullable value even though its own declaration symbol carries no
            // taint of its own — bridge its reads like any other promoted value.
            if ObliviousNullabilityAnalyzer.IsDeconstructedForEachElementTainted(
                this.context.Compilation,
                expression,
                this.context.SemanticModel,
                this.context.SiblingCompilations
            ) {
                return true
            }
            let symbol ISymbol? = this.context.GetSymbolInfo(expression).Symbol
            return switch symbol {
                case local is ILocalSymbol: this.LocalHoldsPromotedValue(local)
                case _ is IFieldSymbol or
                    _ is IPropertySymbol or
                    _ is IParameterSymbol or
                    _ is IMethodSymbol: this.ShouldPromoteToNullableReference(symbol)
                default: false
            }
        }

        private let promotedValueDependents Dictionary[ILocalSymbol, HashSet[ILocalSymbol]] = Dictionary[
            ILocalSymbol,
            HashSet[ILocalSymbol]
        ](SymbolEqualityComparer.Default)
        private var currentPromotedValueQuery ILocalSymbol? = nil
        private var promotedValueScope SyntaxNode? = nil

        private func RecordPromotedValueDependency(local ILocalSymbol) {
            if this.currentPromotedValueQuery is not{} parent || SymbolEqualityComparer.Default.Equals(parent, local) {
                return
            }
            CompilationMeasurements.Count("translation.promoted_value_dependency_reads")
            if !this.promotedValueDependents.TryGetValue(local, out var dependents) {
                dependents = HashSet[ILocalSymbol](SymbolEqualityComparer.Default)
                this.promotedValueDependents.Add(local, dependents)
            }
            if dependents.Add(parent) {
                CompilationMeasurements.Count("translation.promoted_value_retained_dependencies")
            }
        }

        private func InvalidateLocalPromotedValue(local ILocalSymbol) {
            CompilationMeasurements.Count("translation.promoted_value_invalidation_visits")
            this.state.LocalHoldsPromotedValueAnswers.Remove(local)
            if !this.promotedValueDependents.Remove(local, out var dependents) {
                return
            }
            CompilationMeasurements.Count("translation.promoted_value_retained_dependencies", -int64(dependents.Count))
            let pending = Queue[ILocalSymbol](dependents)
            while pending.Count > 0 {
                let dependent = pending.Dequeue()
                CompilationMeasurements.Count("translation.promoted_value_invalidation_visits")
                this.state.LocalHoldsPromotedValueAnswers.Remove(dependent)
                if this.promotedValueDependents.Remove(dependent, out var transitive) {
                    CompilationMeasurements.Count(
                        "translation.promoted_value_retained_dependencies",
                        -int64(transitive.Count)
                    )
                    for next in transitive {
                        pending.Enqueue(next)
                    }
                }
            }
        }

        /// Issue #5602: whether [`local`](paramref) holds a value that G# types `T?` in an oblivious compilation.
        /// The receiver, value, and store rules share this query and its emitted-storage dependencies.
        private func LocalHoldsPromotedValue(local ILocalSymbol) bool {
            if !object.ReferenceEquals(this.promotedValueScope, this.state.CurrentBodyScope) {
                this.promotedValueScope = this.state.CurrentBodyScope
                this.state.LocalHoldsPromotedValueAnswers.Clear()
                for dependents in this.promotedValueDependents.Values {
                    CompilationMeasurements.Count(
                        "translation.promoted_value_retained_dependencies",
                        -int64(dependents.Count)
                    )
                }
                this.promotedValueDependents.Clear()
            }
            this.RecordPromotedValueDependency(local)
            // A composed initializer can name the same local in more than one arm, so the answers
            // are kept (`LocalHoldsPromotedValueAnswers`).
            if this.state.LocalHoldsPromotedValueAnswers.TryGetValue(local, out var answer) {
                return answer
            }
            // A local that its own initializer assigns (`object n = (n = e)`) asks about itself. The
            // inner question adds no evidence, so it answers no and the outer question decides.
            if !this.state.LocalHoldsPromotedValueInProgress.Add(local) {
                return false
            }
            var result = false
            let parent = this.currentPromotedValueQuery
            this.currentPromotedValueQuery = local
            try {
                CompilationMeasurements.Count("translation.promoted_value_evaluations")
                result = this.LocalHoldsPromotedValueCore(local)
            } finally {
                this.currentPromotedValueQuery = parent
                this.state.LocalHoldsPromotedValueInProgress.Remove(local)
            }
            this.state.LocalHoldsPromotedValueAnswers[local] = result
            return result
        }

        private func LocalHoldsPromotedValueCore(local ILocalSymbol) bool {
            // A type clause fixes the storage, so its nullability is the answer. Without a clause, only a
            // certainly non-null initializer gives a certain answer.
            if this.state.EmittedLocalStorageAcceptsNil.TryGetValue(local, out var acceptsNil) &&
                (!acceptsNil || this.state.EmittedLocalTypeClauses.Contains(local)) {
                return acceptsNil
            }
            if this.state.PatternBindings.TryGetValue(local, out var boundReplacement) &&
                this.state.StoredPatternCaptures.Contains(boundReplacement) {
                return true
            }
            if !this.ShouldPromoteToNullableReference(local) &&
                local
                .DeclaringSyntaxReferences
                .FirstOrDefault()
                ?.GetSyntax() is VariableDeclaratorSyntax{Initializer: {Value: {} localInitializer}} {
                return this.InitializerHoldsPromotedValue(localInitializer)
            }
            return this.IsTranslatorWidenedDeclaration(local)
        }

        // Issue #5602: whether G# infers `T?` from the initializer of a local. A composed initializer
        // (`a ?? b`, `c ? a : b`, a switch expression) takes the type of its result arms, so each arm
        // is asked `IsNullablePromotedValue`, which reads its taint. A checked cast arm is `T` in G#
        // whatever its operand is (#3843). An arm that a user-defined conversion converts has the type
        // of the operator's result, as `CoerceReferenceValueTo` emits it. An assignment has the type of
        // its destination's storage.
        private func InitializerHoldsPromotedValue(initializer ExpressionSyntax) bool {
            switch initializer {
                case parenthesized is ParenthesizedExpressionSyntax {
                    return this.InitializerHoldsPromotedValue(parenthesized.Expression)
                }
                case checkedExpression is CheckedExpressionSyntax {
                    return this.InitializerHoldsPromotedValue(checkedExpression.Expression)
                }
                case assignment is AssignmentExpressionSyntax when assignment.IsKind(
                    SyntaxKind.SimpleAssignmentExpression
                ) &&
                    this.context.GetTypeInfo(assignment).Type?.IsReferenceType == true {
                    // An assignment has the type of its destination's storage.
                    if this.context.GetSymbolInfo(assignment.Left).Symbol is ILocalSymbol destination {
                        this.RecordPromotedValueDependency(destination)
                        return this.PatternLocalUsesNullableStorage(assignment.Left) || this.LocalHoldsPromotedValue(
                            destination
                        )
                    }
                    return !this.AssignmentResultHasNonNullStaticType(assignment)
                }
                case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                    return this.InitializerHoldsPromotedValue(coalesce.Right)
                }
                case coalesceAssignment is AssignmentExpressionSyntax when coalesceAssignment.IsKind(
                    SyntaxKind.CoalesceAssignmentExpression
                ) {
                    return !this.CoalesceAssignmentResultIsStaticallyNonNull(coalesceAssignment) &&
                        this.InitializerHoldsPromotedValue(coalesceAssignment.Right)
                }
                case conditional is ConditionalExpressionSyntax {
                    return this.InitializerHoldsPromotedValue(conditional.WhenTrue) ||
                        this.InitializerHoldsPromotedValue(conditional.WhenFalse)
                }
                case switchExpression is SwitchExpressionSyntax {
                    return switchExpression.Arms.Any(
                        (arm SwitchExpressionArmSyntax) -> this.InitializerHoldsPromotedValue(arm.Expression)
                    )
                }
                default {
                    if this.GetUserDefinedConversionInputOperator(
                        initializer,
                        this.context.GetTypeInfo(initializer).ConvertedType,
                        out var convertsValue
                    ) is {} conversionOperator &&
                        convertsValue {
                        return this.MapDelegateLikeReturnType(
                            conversionOperator,
                            isAsync: false,
                            initializer.GetLocation()
                        )
                            ?.IsNullable == true
                    }
                    return this.IsNullablePromotedValue(initializer)
                }
            }
        }

        /// Issue #5602: whether a store into the existing local [`target`](paramref) takes a `T?` value
        /// without a bridge. G# types a local by the storage that its declaration emitted, so a local
        /// that holds a `T?` value (`LocalHoldsPromotedValue`) has `T?` storage. A user-defined
        /// conversion still bridges the input of its operator.
        /// A pattern's physical storage decides writes independently of its matched-value read proof.
        private func LocalStoreAcceptsNil(target ISymbol?) bool {
            if target is not ILocalSymbol local {
                return false
            }
            // Pattern materializers record exact storage. Ordinary inferred-local records can be conservative.
            if local.DeclaringSyntaxReferences.Any(
                (reference SyntaxReference) -> reference.GetSyntax() is SingleVariableDesignationSyntax{
                    Parent: PatternSyntax
                }
            ) {
                // Unknown pattern storage stays unbridged, as in BridgeDeconstructedElementStore.
                return !this.state.EmittedLocalStorageAcceptsNil.TryGetValue(local, out var acceptsNil) || acceptsNil
            }
            return this.IsObliviousCompilation() && this.LocalHoldsPromotedValue(local)
        }

        // Issue #3676: whether <paramref name="expression"/> reads a
        // generated-code declaration that direct null evidence promoted to
        // `T?` (see
        // <c>ObliviousNullabilityAnalyzer.IsGeneratedDeclarationAssignedNull</c>).
        // This is the nullable-ENABLED counterpart of
        // <see cref="IsNullablePromotedValue"/>, deliberately limited to the one
        // promotion this translator performs there — e.g. the LSP
        // `DocumentUri.FromFileSystemPath(...)` whose `return null` branch makes
        // its result `DocumentUri?`, flowing into a `Location{Uri: …}` slot that
        // no evidence widened.
        private func IsGeneratedDeclarationPromotedValue(expression ExpressionSyntax?) bool {
            if expression == nil || this.IsCallableValueExpression(expression) {
                return false
            }
            let source ISymbol? = this.context.GetSymbolInfo(expression).Symbol
            let compilations IReadOnlyList[CSharpCompilation]? = this.context.RepositoryCompilations ??
                this.context.SiblingCompilations
            // Issue #3848: promotion and forgiveness stay symmetric. A value
            // promoted along a pure forwarding edge is `T?` in the emitted G#
            // exactly as a directly-promoted generated declaration is, so it
            // needs the same `!!` when it lands in a sink that KEPT its
            // non-null contract — a hand-authored, nullable-enabled property
            // the C# compiler really did check. Without this the promotion
            // would read as "forwarded nulls are nobody's problem".
            return ObliviousNullabilityAnalyzer.IsGeneratedDeclarationAssignedNull(
                this.context.Compilation,
                source,
                compilations
            ) ||
                ObliviousNullabilityAnalyzer.IsPromotedByPureForwarding(this.context.Compilation, source, compilations)
        }

        // Issue #3848: whether the contextual target of a value position is a
        // declaration this change — and only this change — newly promotes to
        // `T?`. `TranslateValueWithNullForgiveness` asserts unconditionally when
        // `ReceiverNeedsNullForgiveness` fires, BEFORE it ever looks at the
        // target; that ordering was harmless while no promotion could make a
        // return position nullable, and it is why `func Peek(…) Uri? ->
        // Uri.From(fallback)!!` came out asserting a value its own declared
        // return type now accepts. Scoped to the pure-forwarding promotion so
        // every other value position keeps its existing bytes.
        private func IsPureForwardingPromotedTarget(targetSymbol ISymbol?) bool -> targetSymbol != nil &&
            ObliviousNullabilityAnalyzer.IsPromotedByPureForwarding(
            this.context.Compilation,
            targetSymbol,
            this.context.RepositoryCompilations ?? this.context.SiblingCompilations
        )

        private func IsCallableValueExpression(expression ExpressionSyntax?) bool {
            var expression = expression
            while expression is ParenthesizedExpressionSyntax parenthesized {
                expression = parenthesized.Expression
            }
            return expression is AnonymousFunctionExpressionSyntax ||
                this.context.SemanticModel.GetMemberGroup(expression!!).Length > 0
        }

        // Issue #914 (oblivious sink): promote the arrow (delegate) parameter
        // positions of <paramref name="symbol"/>'s type to `T?` for every position
        // that receives a null / promoted-nullable argument at an invocation of the
        // parameter inside its own method. A delegate parameter carries no
        // nullability in oblivious metadata, so a call like `sendOrPost(o => …,
        // null)` is the only evidence that the delegate's second position is really
        // `object?`; without it the `nil -> object` argument is rejected (GS0155).
        // This stays separate because delegate arrow-parameter positions have no
        // declaration symbol to ask; the distinct signal is an invocation of the
        // delegate parameter with a null/promoted-nullable argument.
        private func PromoteDelegateParameterInvokedWithNull(
            type GTypeReference?,
            symbol IParameterSymbol
        ) GTypeReference? {
            if !this.IsObliviousCompilation() ||
                type is not ArrowTypeReference arrow ||
                symbol.Type is not INamedTypeSymbol delegateType ||
                delegateType.TypeKind != TypeKind.Delegate ||
                delegateType.DelegateInvokeMethod == nil {
                return type
            }
            let invoke IMethodSymbol? = delegateType.DelegateInvokeMethod
            if invoke!!.Parameters.Length != arrow.ParameterTypes.Count {
                return type
            }
            let methodSyntax SyntaxNode? = symbol
                .ContainingSymbol
                ?.DeclaringSyntaxReferences
                .FirstOrDefault()
                ?.GetSyntax()
            if methodSyntax == nil {
                return type
            }
            let nullablePositions = HashSet[int32]()
            for invocation in methodSyntax.DescendantNodes().OfType[InvocationExpressionSyntax]() {
                if !this.BindsToGuardSymbol(invocation.Expression, symbol) {
                    continue
                }
                let argumentList = invocation.ArgumentList
                for var i = 0; i < argumentList.Arguments.Count && i < arrow.ParameterTypes.Count; i++ {
                    let argument = argumentList.Arguments[i].Expression
                    if IsNullOrDefaultLiteral(argument) || this.IsNullablePromotedValue(argument) {
                        nullablePositions.Add(i)
                    }
                }
            }
            let delegateMetadataName = GetMetadataTypeName(delegateType.OriginalDefinition)
            for tree in this.context.Compilation.SyntaxTrees {
                let model = TranslationContext.GetEffectiveSemanticModel(this.context.Compilation, tree)
                for declaration in tree.GetRoot().DescendantNodes().OfType[DelegateDeclarationSyntax]() {
                    if model.GetDeclaredSymbol(declaration) is not INamedTypeSymbol declarationSymbol ||
                        GetMetadataTypeName(declarationSymbol) != delegateMetadataName {
                        continue
                    }
                    nullablePositions.Clear()
                    for var i = 0; i < declaration.ParameterList.Parameters.Count; i++ {
                        let declaredParameter IParameterSymbol? = model.GetDeclaredSymbol(
                            declaration.ParameterList.Parameters[i]
                        )
                        if declaredParameter == nil {
                            continue
                        }
                        if declaredParameter
                            .Type
                            .NullableAnnotation == Microsoft
                            .CodeAnalysis
                            .NullableAnnotation
                            .Annotated ||
                            ObliviousNullabilityAnalyzer.IsTainted(
                            this.context.Compilation,
                            declaredParameter,
                            this.context.SiblingCompilations
                        ) {
                            nullablePositions.Add(i)
                        }
                    }
                }
            }
            let parameterTypes = List[GTypeReference](arrow.ParameterTypes.Count)
            let returnTypes = List[GTypeReference](arrow.ReturnTypes)
            var changed = false
            if nullablePositions.Count > 0 {
                for var i = 0; i < arrow.ParameterTypes.Count; i++ {
                    var parameterType GTypeReference? = arrow.ParameterTypes[i]
                    let invokeParameterType = invoke!!.Parameters[i].Type
                    if nullablePositions.Contains(i) &&
                        !parameterType!!.IsNullable &&
                        invokeParameterType != nil &&
                        invokeParameterType.IsReferenceType == true &&
                        invokeParameterType.NullableAnnotation != Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                        parameterType = MakeNullable(parameterType)
                        changed = true
                    }
                    parameterTypes.Add(parameterType!!)
                }
            } else {
                for parameterType in arrow.ParameterTypes {
                    parameterTypes.Add(parameterType)
                }
            }
            if returnTypes.Count == 1 &&
                arrow.IsAsync &&
                !returnTypes[0].IsNullable &&
                this.ShouldPromoteDelegateParameterReturn(symbol, invoke!!, arrow.IsAsync) {
                returnTypes[0] = MakeNullable(returnTypes[0])!!
                changed = true
            }
            return if changed {
                cast[GTypeReference](
                    ArrowTypeReference(parameterTypes, returnTypes, arrow.IsAsync){IsNullable = arrow.IsNullable}
                )
            } else {
                type
            }
        }

        private func IsSystemFuncDelegate(
            delegateType INamedTypeSymbol
        ) bool -> delegateType.TypeKind == TypeKind.Delegate &&
            delegateType.Name == "Func" &&
            delegateType.ContainingType == nil &&
            delegateType.ContainingNamespace?.ToDisplayString() == "System" && delegateType.Arity >= 1

        private func AllSignatureCompilations() List[CSharpCompilation] {
            let compilations = List[CSharpCompilation]{this.context.Compilation}
            let siblings = this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            if siblings != nil {
                for sibling in siblings {
                    if sibling != nil && !compilations.Any(
                        (existing CSharpCompilation) -> object.ReferenceEquals(existing, sibling)
                    ) {
                        compilations.Add(sibling)
                    }
                }
            }
            return compilations
        }

        private func FindDependencyCompilation(assembly IAssemblySymbol?) CSharpCompilation? {
            if assembly == nil {
                return nil
            }
            if SymbolEqualityComparer.Default.Equals(this.context.Compilation.Assembly, assembly) {
                return this.context.Compilation
            }
            let targetIdentity = assembly.Identity.GetDisplayName()
            let targetName = assembly.Name
            if this.context.SiblingCompilations is {} siblings {
                for sibling in siblings {
                    if sibling != nil &&
                        (
                        sibling.Assembly.Identity.GetDisplayName() == targetIdentity || sibling.AssemblyName ==
                        targetName
                    ) {
                        return sibling
                    }
                }
            }
            return nil
        }

        // Dependency-only compilation closure for signature-contract evidence (never
        // consults RepositoryCompilations or reverse dependents so standalone and
        // repository migrations produce identical upstream signatures).
        private func DependencyCompilationsFor(symbol ISymbol) List[CSharpCompilation] {
            let ownerComp = this.FindDependencyCompilation(symbol.ContainingAssembly)
            if ownerComp == nil {
                return List[CSharpCompilation]()
            }
            let available = List[CSharpCompilation]{this.context.Compilation}
            if this.context.SiblingCompilations is {} siblings {
                for sibling in siblings {
                    if sibling != nil && !available.Any(
                        (existing CSharpCompilation) -> object.ReferenceEquals(existing, sibling)
                    ) {
                        available.Add(sibling)
                    }
                }
            }
            let result = List[CSharpCompilation]{ownerComp}
            let queue = Queue[CSharpCompilation]()
            queue.Enqueue(ownerComp)
            while queue.Count > 0 {
                let cur = queue.Dequeue()
                for refAsm in cur.ReferencedAssemblyNames {
                    let refDisplay = refAsm.GetDisplayName()
                    let refName = refAsm.Name
                    for candidate in available {
                        if !result.Any((existing CSharpCompilation) -> object.ReferenceEquals(existing, candidate)) &&
                            (
                            candidate.Assembly.Identity.GetDisplayName() == refDisplay || candidate.AssemblyName ==
                            refName
                        ) {
                            result.Add(candidate)
                            queue.Enqueue(candidate)
                        }
                    }
                }
            }
            return result
        }

        private func GetDelegatePromotionCache() DelegatePromotionCacheState -> DelegatePromotionCache.GetOrCreateValue(
            this.context.CatalogIdentity
        )
            .GetValue(this.context.Compilation, (_ Compilation) -> DelegatePromotionCacheState())

        private func GetCachedDeclaredTypes(comp CSharpCompilation, cache DelegatePromotionCacheState) List[
            INamedTypeSymbol
        ] -> cache
            .DeclaredTypes
            .GetOrAdd(
            comp,
            func (targetComp Compilation) List[INamedTypeSymbol] {
                let types = List[INamedTypeSymbol]()
                let seen = HashSet[ISymbol](SymbolEqualityComparer.Default)
                for root in TranslationContext.GetEffectiveSyntaxRoots(targetComp) {
                    let model = TranslationContext.GetEffectiveSemanticModel(targetComp, root.SyntaxTree)
                    for typeDecl in root.DescendantNodes().OfType[BaseTypeDeclarationSyntax]() {
                        if model.GetDeclaredSymbol(typeDecl) is INamedTypeSymbol declaredType && seen.Add(
                            declaredType
                        ) {
                            types.Add(declaredType)
                        }
                    }
                }
                return types
            }
        )

        private func SignatureMemberKey(symbol ISymbol) string {
            let def = symbol.OriginalDefinition
            let asmId = def.ContainingAssembly?.Identity.GetDisplayName() ?? ""
            let docId = def.GetDocumentationCommentId()
            if !string.IsNullOrEmpty(docId) {
                return asmId + "|" + docId
            }
            let enclosingId = if def.ContainingSymbol != nil {
                this.SignatureMemberKey(def.ContainingSymbol)
            } else {
                ""
            }
            let syntaxRef = def.DeclaringSyntaxReferences.FirstOrDefault()
            let locTag = if syntaxRef != nil {
                (syntaxRef.SyntaxTree.FilePath ?? "") +
                    "@" +
                    syntaxRef.Span.Start.ToString(CultureInfo.InvariantCulture)
            } else {
                ""
            }
            return asmId + "|" + enclosingId + "|" + def.ToDisplayString() + "|" + locTag
        }

        private func CollectMethodSignatureGroup(seed IMethodSymbol, compilations List[CSharpCompilation]) List[
            IMethodSymbol
        ] {
            if seed.MethodKind == MethodKind.LocalFunction || seed.MethodKind == MethodKind.AnonymousFunction {
                return List[IMethodSymbol]{seed.OriginalDefinition}
            }
            let cache = this.GetDelegatePromotionCache()
            let scopeKey = string.Join(
                ",",
                compilations.Select((c CSharpCompilation) -> c.Assembly.Identity.GetDisplayName()).OrderBy(
                    (s string) -> s,
                    System.StringComparer.Ordinal
                )
            )
            let seedKey = this.SignatureMemberKey(seed)
            let scopedSeedKey = scopeKey + "|" + seedKey
            if cache.MethodSignatureGroups.TryGetValue(scopedSeedKey, out var cachedGroup) {
                return cachedGroup
            }
            let group = List[IMethodSymbol]()
            let seenKeys = HashSet[string](System.StringComparer.Ordinal)
            let queue = Queue[IMethodSymbol]()
            let canonicalize = func (candidate IMethodSymbol) IMethodSymbol {
                let def = candidate.OriginalDefinition
                if def.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                    let ownerName = def.ContainingAssembly?.Identity.GetDisplayName()
                    if !string.IsNullOrEmpty(ownerName) {
                        for comp in compilations {
                            if comp.Assembly.Identity.GetDisplayName() == ownerName &&
                                ObliviousNullabilityAnalyzer.RemapToCompilation(comp, def) is IMethodSymbol sourceDef &&
                                !sourceDef.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                                return sourceDef.OriginalDefinition
                            }
                        }
                    }
                }
                return def
            }
            let enqueue = func (candidate IMethodSymbol?) {
                if candidate == nil {
                    return
                }
                let def = canonicalize(candidate)
                if seenKeys.Add(this.SignatureMemberKey(def)) {
                    group.Add(def)
                    queue.Enqueue(def)
                }
            }
            enqueue(seed)
            while queue.Count > 0 {
                let current = queue.Dequeue()
                if current.OverriddenMethod != nil {
                    enqueue(current.OverriddenMethod)
                }
                for explicitImpl in current.ExplicitInterfaceImplementations {
                    enqueue(explicitImpl)
                }
                if current.ContainingType is {} ownerType {
                    for iface in ownerType.AllInterfaces {
                        for ifaceMethod in iface.GetMembers(current.Name).OfType[IMethodSymbol]() {
                            if ownerType.FindImplementationForInterfaceMember(ifaceMethod) is IMethodSymbol impl &&
                                SymbolEqualityComparer.Default.Equals(impl.OriginalDefinition, current) {
                                enqueue(ifaceMethod)
                            }
                        }
                    }
                }
                for comp in compilations {
                    let remapped IMethodSymbol? = if SymbolEqualityComparer.Default.Equals(
                        current.ContainingAssembly,
                        comp.Assembly
                    ) &&
                        !current.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                        current
                    } else {
                        (
                            ObliviousNullabilityAnalyzer.RemapToCompilation(comp, current) as IMethodSymbol
                        )?.OriginalDefinition
                    }
                    if remapped == nil {
                        continue
                    }
                    for declaredType in this.GetCachedDeclaredTypes(comp, cache) {
                        if remapped.ContainingType?.TypeKind == TypeKind.Interface &&
                            declaredType.TypeKind != TypeKind.Interface {
                            for iface in declaredType.AllInterfaces {
                                if SymbolEqualityComparer.Default.Equals(
                                    iface.OriginalDefinition,
                                    remapped.ContainingType.OriginalDefinition
                                ) {
                                    for ifaceMember in iface.GetMembers(remapped.Name).OfType[IMethodSymbol]() {
                                        if SymbolEqualityComparer.Default.Equals(
                                            ifaceMember.OriginalDefinition,
                                            remapped
                                        ) &&
                                            declaredType.FindImplementationForInterfaceMember(
                                            ifaceMember
                                        ) is IMethodSymbol impl {
                                            enqueue(impl)
                                        }
                                    }
                                }
                            }
                        } else if declaredType.TypeKind != TypeKind.Interface {
                            for iface in declaredType.AllInterfaces {
                                for ifaceMember in iface.GetMembers(remapped.Name).OfType[IMethodSymbol]() {
                                    if declaredType.FindImplementationForInterfaceMember(
                                        ifaceMember
                                    ) is IMethodSymbol impl &&
                                        SymbolEqualityComparer.Default.Equals(impl.OriginalDefinition, remapped) {
                                        enqueue(ifaceMember)
                                    }
                                }
                            }
                        }
                        for member in declaredType.GetMembers(remapped.Name).OfType[IMethodSymbol]() {
                            if member.OverriddenMethod is {} overridden && SymbolEqualityComparer.Default.Equals(
                                overridden.OriginalDefinition,
                                remapped
                            ) {
                                enqueue(member)
                            }
                            for explicitImpl in member.ExplicitInterfaceImplementations {
                                if SymbolEqualityComparer.Default.Equals(explicitImpl.OriginalDefinition, remapped) {
                                    enqueue(member)
                                }
                            }
                        }
                    }
                }
            }
            for key in seenKeys {
                cache.MethodSignatureGroups.TryAdd(scopeKey + "|" + key, group)
            }
            cache.MethodSignatureGroups.TryAdd(scopedSeedKey, group)
            return group
        }

        private func CollectEventSignatureGroup(seed IEventSymbol, compilations List[CSharpCompilation]) List[
            IEventSymbol
        ] {
            let cache = this.GetDelegatePromotionCache()
            let seedKey = this.SignatureMemberKey(seed)
            if cache.EventSignatureGroups.TryGetValue(seedKey, out var cachedGroup) {
                return cachedGroup
            }
            let group = List[IEventSymbol]()
            let seenKeys = HashSet[string](System.StringComparer.Ordinal)
            let queue = Queue[IEventSymbol]()
            let canonicalize = func (candidate IEventSymbol) IEventSymbol {
                let def = candidate.OriginalDefinition
                if def.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                    let ownerName = def.ContainingAssembly?.Identity.GetDisplayName()
                    if !string.IsNullOrEmpty(ownerName) {
                        for comp in compilations {
                            if comp.Assembly.Identity.GetDisplayName() == ownerName &&
                                ObliviousNullabilityAnalyzer.RemapToCompilation(comp, def) is IEventSymbol sourceDef &&
                                !sourceDef.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                                return sourceDef.OriginalDefinition
                            }
                        }
                    }
                }
                return def
            }
            let enqueue = func (candidate IEventSymbol?) {
                if candidate == nil {
                    return
                }
                let def = canonicalize(candidate)
                if seenKeys.Add(this.SignatureMemberKey(def)) {
                    group.Add(def)
                    queue.Enqueue(def)
                }
            }
            enqueue(seed)
            while queue.Count > 0 {
                let current = queue.Dequeue()
                if current.OverriddenEvent != nil {
                    enqueue(current.OverriddenEvent)
                }
                for explicitImpl in current.ExplicitInterfaceImplementations {
                    enqueue(explicitImpl)
                }
                if current.ContainingType is {} ownerType {
                    for iface in ownerType.AllInterfaces {
                        for ifaceEvent in iface.GetMembers(current.Name).OfType[IEventSymbol]() {
                            if ownerType.FindImplementationForInterfaceMember(ifaceEvent) is IEventSymbol impl &&
                                SymbolEqualityComparer.Default.Equals(impl.OriginalDefinition, current) {
                                enqueue(ifaceEvent)
                            }
                        }
                    }
                }
                for comp in compilations {
                    let remapped IEventSymbol? = if SymbolEqualityComparer.Default.Equals(
                        current.ContainingAssembly,
                        comp.Assembly
                    ) &&
                        !current.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                        current
                    } else {
                        (
                            ObliviousNullabilityAnalyzer.RemapToCompilation(comp, current) as IEventSymbol
                        )?.OriginalDefinition
                    }
                    if remapped == nil {
                        continue
                    }
                    for root in TranslationContext.GetEffectiveSyntaxRoots(comp) {
                        let model = TranslationContext.GetEffectiveSemanticModel(comp, root.SyntaxTree)
                        for eventDecl in root.DescendantNodes().OfType[EventDeclarationSyntax]() {
                            if model.GetDeclaredSymbol(eventDecl) is not IEventSymbol enclosingEvent {
                                continue
                            }
                            let addParam IParameterSymbol? = enclosingEvent.AddMethod?.Parameters.FirstOrDefault()
                            let removeParam IParameterSymbol? = enclosingEvent.RemoveMethod?.Parameters.FirstOrDefault()
                            for assign in eventDecl.DescendantNodes().OfType[AssignmentExpressionSyntax]() {
                                if !assign.IsKind(SyntaxKind.AddAssignmentExpression) && !assign.IsKind(
                                    SyntaxKind.SubtractAssignmentExpression
                                ) {
                                    continue
                                }
                                let rhsSym ISymbol? = model.GetSymbolInfo(Unparenthesize(assign.Right)!!).Symbol
                                if rhsSym != nil &&
                                    (
                                    (addParam != nil && SymbolEqualityComparer.Default.Equals(rhsSym, addParam)) ||
                                        (
                                        removeParam != nil && SymbolEqualityComparer.Default.Equals(rhsSym, removeParam)
                                    )
                                ) &&
                                    model.GetSymbolInfo(assign.Left).Symbol is IEventSymbol lhsEvent &&
                                    SymbolEqualityComparer.Default.Equals(lhsEvent.OriginalDefinition, remapped) {
                                    enqueue(enclosingEvent)
                                }
                            }
                        }
                    }
                    for declaredType in this.GetCachedDeclaredTypes(comp, cache) {
                        if remapped.ContainingType?.TypeKind == TypeKind.Interface &&
                            declaredType.TypeKind != TypeKind.Interface {
                            for iface in declaredType.AllInterfaces {
                                if SymbolEqualityComparer.Default.Equals(
                                    iface.OriginalDefinition,
                                    remapped.ContainingType.OriginalDefinition
                                ) {
                                    for ifaceMember in iface.GetMembers(remapped.Name).OfType[IEventSymbol]() {
                                        if SymbolEqualityComparer.Default.Equals(
                                            ifaceMember.OriginalDefinition,
                                            remapped
                                        ) &&
                                            declaredType.FindImplementationForInterfaceMember(
                                            ifaceMember
                                        ) is IEventSymbol impl {
                                            enqueue(impl)
                                        }
                                    }
                                }
                            }
                        } else if declaredType.TypeKind != TypeKind.Interface {
                            for iface in declaredType.AllInterfaces {
                                for ifaceMember in iface.GetMembers(remapped.Name).OfType[IEventSymbol]() {
                                    if declaredType.FindImplementationForInterfaceMember(
                                        ifaceMember
                                    ) is IEventSymbol impl &&
                                        SymbolEqualityComparer.Default.Equals(impl.OriginalDefinition, remapped) {
                                        enqueue(ifaceMember)
                                    }
                                }
                            }
                        }
                        for member in declaredType.GetMembers(remapped.Name).OfType[IEventSymbol]() {
                            if member.OverriddenEvent is {} overridden && SymbolEqualityComparer.Default.Equals(
                                overridden.OriginalDefinition,
                                remapped
                            ) {
                                enqueue(member)
                            }
                            for explicitImpl in member.ExplicitInterfaceImplementations {
                                if SymbolEqualityComparer.Default.Equals(explicitImpl.OriginalDefinition, remapped) {
                                    enqueue(member)
                                }
                            }
                        }
                    }
                }
                // Custom add/remove accessors that forward `value` into another event
                // (`_backing += value` / `_backing -= value`) couple both events' contracts.
                if current.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() is EventDeclarationSyntax eventDecl {
                    let ownerComp CSharpCompilation? = compilations.FirstOrDefault(
                        (c CSharpCompilation) -> c.SyntaxTrees.Contains(eventDecl.SyntaxTree)
                    )
                    if ownerComp != nil {
                        let model = TranslationContext.GetEffectiveSemanticModel(ownerComp, eventDecl.SyntaxTree)
                        let addParam IParameterSymbol? = current.AddMethod?.Parameters.FirstOrDefault()
                        let removeParam IParameterSymbol? = current.RemoveMethod?.Parameters.FirstOrDefault()
                        for assign in eventDecl.DescendantNodes().OfType[AssignmentExpressionSyntax]() {
                            if !assign.IsKind(SyntaxKind.AddAssignmentExpression) && !assign.IsKind(
                                SyntaxKind.SubtractAssignmentExpression
                            ) {
                                continue
                            }
                            let rhsSym ISymbol? = model.GetSymbolInfo(Unparenthesize(assign.Right)!!).Symbol
                            if rhsSym != nil &&
                                (
                                (addParam != nil && SymbolEqualityComparer.Default.Equals(rhsSym, addParam)) ||
                                    (removeParam != nil && SymbolEqualityComparer.Default.Equals(rhsSym, removeParam))
                            ) &&
                                model.GetSymbolInfo(assign.Left).Symbol is IEventSymbol forwardedEvent {
                                enqueue(forwardedEvent)
                            }
                        }
                    }
                }
            }
            for key in seenKeys {
                cache.EventSignatureGroups.TryAdd(key, group)
            }
            cache.EventSignatureGroups.TryAdd(seedKey, group)
            return group
        }

        private func CustomEventAccessorStorageCanPromote(
            member IEventSymbol,
            compilations List[CSharpCompilation]
        ) bool {
            if member.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() is not EventDeclarationSyntax eventDecl {
                return true
            }
            let ownerComp CSharpCompilation? = compilations.FirstOrDefault(
                (c CSharpCompilation) -> c.SyntaxTrees.Contains(eventDecl.SyntaxTree)
            )
            if ownerComp == nil {
                return false
            }
            let model = TranslationContext.GetEffectiveSemanticModel(ownerComp, eventDecl.SyntaxTree)
            let isPromotableDelegateStorage = func (target ISymbol?) bool {
                if target == nil {
                    return false
                }
                if target is IEventSymbol {
                    return true
                }
                let unreduced = UnreducedDefinition(target)
                let storageType ITypeSymbol? = StorageType(unreduced)
                if storageType == nil {
                    return false
                }
                if storageType.SpecialType == SpecialType.System_Object ||
                    storageType.SpecialType == SpecialType.System_Delegate ||
                    storageType.SpecialType == SpecialType.System_MulticastDelegate {
                    return true
                }
                if storageType is not INamedTypeSymbol targetDelegate || !this.IsSystemFuncDelegate(targetDelegate) ||
                    targetDelegate.DelegateInvokeMethod is not{} targetInvoke ||
                    targetInvoke.ReturnType is not INamedTypeSymbol targetTask ||
                    !IsGenericTaskLike(targetTask) {
                    return false
                }
                let targetInner = targetTask.TypeArguments[0]
                if !targetInner.IsReferenceType {
                    return false
                }
                if targetInner.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                    return true
                }
                if targetInner.NullableAnnotation != Microsoft.CodeAnalysis.NullableAnnotation.None ||
                    !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(targetInner) {
                    return false
                }
                if unreduced.DeclaringSyntaxReferences.IsDefaultOrEmpty || !SymbolEqualityComparer.Default.Equals(
                    unreduced.ContainingAssembly,
                    ownerComp.Assembly
                ) {
                    return false
                }
                if unreduced is IParameterSymbol targetParam &&
                    targetParam.ContainingSymbol is IMethodSymbol targetMethod {
                    let paramGroup = this.CollectMethodSignatureGroup(targetMethod.OriginalDefinition, compilations)
                    for groupMethod in paramGroup {
                        if targetParam.Ordinal >= groupMethod.Parameters.Length {
                            return false
                        }
                        let groupParam = groupMethod.Parameters[targetParam.Ordinal]
                        if groupParam.Type is not INamedTypeSymbol groupDelegate || !this.IsSystemFuncDelegate(
                            groupDelegate
                        ) ||
                            groupDelegate.DelegateInvokeMethod is not{} groupInvoke ||
                            groupInvoke.ReturnType is not INamedTypeSymbol groupTask ||
                            !IsGenericTaskLike(groupTask) {
                            return false
                        }
                        let groupInner = groupTask.TypeArguments[0]
                        if !groupInner.IsReferenceType {
                            return false
                        }
                        if groupInner.NullableAnnotation != Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                            if groupMethod.DeclaringSyntaxReferences.IsDefaultOrEmpty ||
                                !SymbolEqualityComparer.Default.Equals(
                                groupMethod.ContainingAssembly,
                                ownerComp.Assembly
                            ) ||
                                groupInner.NullableAnnotation != Microsoft.CodeAnalysis.NullableAnnotation.None ||
                                !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(groupInner) ||
                                !PartialPartnerAllowsObliviousPromotion(groupParam) {
                                return false
                            }
                        }
                    }
                    if this.MethodGroupConversionBlocksDelegateParameterPromotion(
                        targetParam.Ordinal,
                        isAsync: true,
                        paramGroup,
                        compilations
                    ) {
                        return false
                    }
                    return true
                }
                if unreduced is IPropertySymbol targetProp {
                    let propCache = this.GetDelegatePromotionCache()
                    let propGroup = List[IPropertySymbol]()
                    let seenPropKeys = HashSet[string](System.StringComparer.Ordinal)
                    let propQueue = Queue[IPropertySymbol]()
                    let canonicalizeProp = func (candidate IPropertySymbol) IPropertySymbol {
                        let def = candidate.OriginalDefinition
                        if def.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                            let ownerName = def.ContainingAssembly?.Identity.GetDisplayName()
                            if !string.IsNullOrEmpty(ownerName) {
                                for comp in compilations {
                                    if comp.Assembly.Identity.GetDisplayName() == ownerName &&
                                        ObliviousNullabilityAnalyzer.RemapToCompilation(
                                        comp,
                                        def
                                    ) is IPropertySymbol sourceDef &&
                                        !sourceDef.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                                        return sourceDef.OriginalDefinition
                                    }
                                }
                            }
                        }
                        return def
                    }
                    let enqueueProp = func (candidate IPropertySymbol?) {
                        if candidate == nil {
                            return
                        }
                        let def = canonicalizeProp(candidate)
                        if seenPropKeys.Add(this.SignatureMemberKey(def)) {
                            propGroup.Add(def)
                            propQueue.Enqueue(def)
                        }
                    }
                    enqueueProp(targetProp)
                    while propQueue.Count > 0 {
                        let cur = propQueue.Dequeue()
                        if cur.OverriddenProperty != nil {
                            enqueueProp(cur.OverriddenProperty)
                        }
                        for explicitImpl in cur.ExplicitInterfaceImplementations {
                            enqueueProp(explicitImpl)
                        }
                        if cur.ContainingType is {} curOwner {
                            for iface in curOwner.AllInterfaces {
                                for ifaceProp in iface.GetMembers(cur.Name).OfType[IPropertySymbol]() {
                                    if curOwner.FindImplementationForInterfaceMember(
                                        ifaceProp
                                    ) is IPropertySymbol impl &&
                                        SymbolEqualityComparer.Default.Equals(impl.OriginalDefinition, cur) {
                                        enqueueProp(ifaceProp)
                                    }
                                }
                            }
                        }
                        for comp in compilations {
                            let remappedProp IPropertySymbol? = if SymbolEqualityComparer.Default.Equals(
                                cur.ContainingAssembly,
                                comp.Assembly
                            ) &&
                                !cur.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                                cur
                            } else {
                                (
                                    ObliviousNullabilityAnalyzer.RemapToCompilation(comp, cur) as IPropertySymbol
                                )?.OriginalDefinition
                            }
                            if remappedProp == nil {
                                continue
                            }
                            for declType in this.GetCachedDeclaredTypes(comp, propCache) {
                                if declType.TypeKind == TypeKind.Interface {
                                    continue
                                }
                                if remappedProp.ContainingType?.TypeKind == TypeKind.Interface {
                                    for iface in declType.AllInterfaces {
                                        if SymbolEqualityComparer.Default.Equals(
                                            iface.OriginalDefinition,
                                            remappedProp.ContainingType.OriginalDefinition
                                        ) {
                                            for ifaceProp in iface.GetMembers(remappedProp.Name)
                                                .OfType[IPropertySymbol]() {
                                                if SymbolEqualityComparer.Default.Equals(
                                                    ifaceProp.OriginalDefinition,
                                                    remappedProp
                                                ) &&
                                                    declType.FindImplementationForInterfaceMember(
                                                    ifaceProp
                                                ) is IPropertySymbol impl {
                                                    enqueueProp(impl)
                                                }
                                            }
                                        }
                                    }
                                } else {
                                    for iface in declType.AllInterfaces {
                                        for ifaceProp in iface.GetMembers(remappedProp.Name).OfType[IPropertySymbol]() {
                                            if declType.FindImplementationForInterfaceMember(
                                                ifaceProp
                                            ) is IPropertySymbol impl &&
                                                SymbolEqualityComparer.Default.Equals(
                                                impl.OriginalDefinition,
                                                remappedProp
                                            ) {
                                                enqueueProp(ifaceProp)
                                            }
                                        }
                                    }
                                }
                                for m in declType.GetMembers(remappedProp.Name).OfType[IPropertySymbol]() {
                                    if m.OverriddenProperty is {} ov && SymbolEqualityComparer.Default.Equals(
                                        ov.OriginalDefinition,
                                        remappedProp
                                    ) {
                                        enqueueProp(m)
                                    }
                                    for explicitImpl in m.ExplicitInterfaceImplementations {
                                        if SymbolEqualityComparer.Default.Equals(
                                            explicitImpl.OriginalDefinition,
                                            remappedProp
                                        ) {
                                            enqueueProp(m)
                                        }
                                    }
                                }
                            }
                        }
                    }
                    for groupProp in propGroup {
                        if groupProp.Type is not INamedTypeSymbol groupDelegate || !this.IsSystemFuncDelegate(
                            groupDelegate
                        ) ||
                            groupDelegate.DelegateInvokeMethod is not{} groupInvoke ||
                            groupInvoke.ReturnType is not INamedTypeSymbol groupTask ||
                            !IsGenericTaskLike(groupTask) {
                            return false
                        }
                        let groupInner = groupTask.TypeArguments[0]
                        if !groupInner.IsReferenceType {
                            return false
                        }
                        if groupInner.NullableAnnotation != Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                            if groupProp.DeclaringSyntaxReferences.IsDefaultOrEmpty ||
                                !SymbolEqualityComparer.Default.Equals(
                                groupProp.ContainingAssembly,
                                ownerComp.Assembly
                            ) ||
                                groupInner.NullableAnnotation != Microsoft.CodeAnalysis.NullableAnnotation.None ||
                                !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(groupInner) {
                                return false
                            }
                        }
                    }
                    return true
                }
                return true
            }
            let accessors = List[(Node AccessorDeclarationSyntax, Param IParameterSymbol)]()
            if eventDecl.AccessorList is {} accessorList {
                for accessor in accessorList.Accessors {
                    if accessor.IsKind(SyntaxKind.AddAccessorDeclaration) &&
                        member.AddMethod?.Parameters.FirstOrDefault() is {} addParam {
                        accessors.Add((accessor, addParam))
                    } else if accessor.IsKind(SyntaxKind.RemoveAccessorDeclaration) &&
                        member.RemoveMethod?.Parameters.FirstOrDefault() is {} removeParam {
                        accessors.Add((accessor, removeParam))
                    }
                }
            }
            for (accessor, valParam) in accessors {
                for id in accessor.DescendantNodes().OfType[IdentifierNameSyntax]() {
                    if !SymbolEqualityComparer.Default.Equals(model.GetSymbolInfo(id).Symbol, valParam) {
                        continue
                    }
                    var expr ExpressionSyntax = id
                    while expr.Parent is ParenthesizedExpressionSyntax paren {
                        expr = paren
                    }
                    let ok = switch expr.Parent {
                        case assign is AssignmentExpressionSyntax when assign.Right == expr &&
                            (
                            assign.IsKind(SyntaxKind.SimpleAssignmentExpression) || assign.IsKind(
                                SyntaxKind.AddAssignmentExpression
                            ) ||
                                assign.IsKind(SyntaxKind.SubtractAssignmentExpression)
                        ): isPromotableDelegateStorage(model.GetSymbolInfo(assign.Left).Symbol)
                        case bin is BinaryExpressionSyntax when bin.IsKind(SyntaxKind.EqualsExpression) || bin.IsKind(
                            SyntaxKind.NotEqualsExpression
                        ): true
                        case _ is IsPatternExpressionSyntax: true
                        case arg is ArgumentSyntax when arg.Expression == expr: (
                            model.GetOperation(arg) is IArgumentOperation{Parameter: {} argParam} &&
                                isPromotableDelegateStorage(argParam)
                        )
                        default: false
                    }
                    if !ok {
                        return false
                    }
                }
            }
            return true
        }

        private let activeEventPromotionKeys HashSet[string] = HashSet[string](System.StringComparer.Ordinal)

        private func MethodReferenceExpression(name SimpleNameSyntax) ExpressionSyntax {
            if name.Parent is MemberAccessExpressionSyntax ma && ma.Name == name {
                return ma
            }
            if name.Parent is MemberBindingExpressionSyntax mb && mb.Name == name {
                return mb
            }
            return name
        }

        private func IsDirectMethodInvocationOrNameOf(
            name SimpleNameSyntax,
            model SemanticModel,
            out expr ExpressionSyntax
        ) bool {
            expr = this.MethodReferenceExpression(name)
            var current ExpressionSyntax = expr
            while current.Parent is ParenthesizedExpressionSyntax paren {
                current = paren
            }
            if current.Parent is InvocationExpressionSyntax inv && inv.Expression == current {
                return true
            }
            if current.Parent is ArgumentSyntax arg &&
                arg.Parent?.Parent is InvocationExpressionSyntax nameOfInv &&
                nameOfInv.Expression is IdentifierNameSyntax{Identifier: {ValueText: "nameof"}} &&
                model.GetSymbolInfo(nameOfInv).Symbol == nil {
                return true
            }
            return false
        }

        private func CanonicalMethodGroupKey(group List[IMethodSymbol]) string {
            var canonical = ""
            for member in group {
                let memberKey = this.SignatureMemberKey(member)
                if canonical.Length == 0 || string.CompareOrdinal(memberKey, canonical) < 0 {
                    canonical = memberKey
                }
            }
            return canonical
        }

        private func CanonicalEventGroupKey(group List[IEventSymbol]) string {
            var canonical = ""
            for member in group {
                let memberKey = this.SignatureMemberKey(member)
                if canonical.Length == 0 || string.CompareOrdinal(memberKey, canonical) < 0 {
                    canonical = memberKey
                }
            }
            return canonical
        }

        private func TryGetMethodGroupSymbol(
            expression ExpressionSyntax,
            model SemanticModel,
            out method IMethodSymbol?
        ) bool {
            if !model.GetMemberGroup(expression).IsDefaultOrEmpty && model.GetSymbolInfo(expression)
                .Symbol is IMethodSymbol m {
                method = m
                return true
            }
            method = nil
            return false
        }

        private func MethodGroupTargetAdmitsNullableReturn(
            expr ExpressionSyntax,
            model SemanticModel,
            paramOrdinal int32,
            isAsync bool
        ) bool {
            let converted = model.GetTypeInfo(expr).ConvertedType as INamedTypeSymbol
            let convertedInvoke = converted?.DelegateInvokeMethod
            if convertedInvoke != nil &&
                paramOrdinal < convertedInvoke.Parameters.Length &&
                convertedInvoke.Parameters[paramOrdinal].Type is INamedTypeSymbol targetDel &&
                targetDel.DelegateInvokeMethod is {} targetDelInvoke {
                let targetRet ITypeSymbol? = if isAsync {
                    if targetDelInvoke.ReturnType is INamedTypeSymbol tTask && IsGenericTaskLike(tTask) {
                        tTask.TypeArguments[0]
                    } else {
                        default(ITypeSymbol?)
                    }
                } else {
                    targetDelInvoke.ReturnType
                }
                return targetRet?.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated
            }
            return false
        }

        private func MethodGroupConversionBlocksDelegateParameterPromotion(
            paramOrdinal int32,
            isAsync bool,
            group List[IMethodSymbol],
            compilations List[CSharpCompilation]
        ) bool {
            for comp in compilations {
                let targetMethodDefs = HashSet[ISymbol](SymbolEqualityComparer.Default)
                for member in group {
                    let mapped IMethodSymbol? = if object.ReferenceEquals(comp, this.context.Compilation) &&
                        SymbolEqualityComparer.Default.Equals(member.ContainingAssembly, comp.Assembly) {
                        member
                    } else {
                        (
                            ObliviousNullabilityAnalyzer.RemapToCompilation(comp, member) as IMethodSymbol
                        )?.OriginalDefinition
                    }
                    if mapped != nil {
                        targetMethodDefs.Add(mapped)
                    }
                }
                if targetMethodDefs.Count == 0 {
                    continue
                }
                for root in TranslationContext.GetEffectiveSyntaxRoots(comp) {
                    let model = TranslationContext.GetEffectiveSemanticModel(comp, root.SyntaxTree)
                    for name in TranslationContext.GetEffectiveNodes(root, comp).OfType[SimpleNameSyntax]() {
                        if model.GetSymbolInfo(name).Symbol is not IMethodSymbol usedMethod ||
                            !targetMethodDefs.Contains(usedMethod.OriginalDefinition) {
                            continue
                        }
                        if !this.IsDirectMethodInvocationOrNameOf(name, model, out var expr) &&
                            !this.MethodGroupTargetAdmitsNullableReturn(expr, model, paramOrdinal, isAsync) {
                            return true
                        }
                    }
                }
            }
            return false
        }

        private func DelegateParameterBlockedByMethodGroup(
            symbol IParameterSymbol,
            positions ObliviousPositionSet?
        ) bool {
            if positions == nil || symbol.Type is not INamedTypeSymbol paramDelegate || !this.IsSystemFuncDelegate(
                paramDelegate
            ) ||
                paramDelegate.DelegateInvokeMethod is not{} paramInvoke ||
                paramInvoke.ReturnType is not INamedTypeSymbol paramTask ||
                !IsGenericTaskLike(paramTask) ||
                symbol.ContainingSymbol is not IMethodSymbol ownerMethod {
                return false
            }
            let retPos = IndexPosition(paramDelegate.TypeArguments.Length - 1) + ".0"
            if !positions.Nullable.Contains(retPos) && !positions.Platform.Contains(retPos) {
                return false
            }
            let compilations = this.DependencyCompilationsFor(ownerMethod)
            let group = this.CollectMethodSignatureGroup(ownerMethod.OriginalDefinition, compilations)
            return this.MethodGroupConversionBlocksDelegateParameterPromotion(
                symbol.Ordinal,
                isAsync: true,
                group,
                compilations
            )
        }

        private func ReportUnsupportedDownstreamNullableCallback(
            argument ArgumentSyntax,
            targetParameter IParameterSymbol?
        ) {
            if targetParameter == nil ||
                targetParameter.ContainingSymbol is not IMethodSymbol targetMethod ||
                SymbolEqualityComparer.Default.Equals(
                targetMethod.ContainingAssembly,
                this.context.Compilation.Assembly
            ) {
                return
            }
            if targetParameter.Type is not INamedTypeSymbol paramDelegate || !this.IsSystemFuncDelegate(
                paramDelegate
            ) ||
                paramDelegate.DelegateInvokeMethod is not{} paramInvoke {
                return
            }
            let isAsync = paramInvoke.ReturnType is INamedTypeSymbol taskLike && IsGenericTaskLike(taskLike)
            let effectiveReturn ITypeSymbol? = if isAsync {
                (paramInvoke.ReturnType as INamedTypeSymbol)!!.TypeArguments[0]
            } else {
                paramInvoke.ReturnType
            }
            if effectiveReturn == nil ||
                !effectiveReturn.IsReferenceType ||
                effectiveReturn.NullableAnnotation != Microsoft.CodeAnalysis.NullableAnnotation.None {
                return
            }
            let upstreamComp = this.FindDependencyCompilation(targetMethod.ContainingAssembly)
            if upstreamComp == nil {
                return
            }
            let argExpr = Unparenthesize(argument.Expression)
            if argExpr == nil || IsNullOrDefaultLiteral(argExpr) {
                return
            }
            if !this.DelegateArgumentReturnsNullable(argExpr, this.context.SemanticModel, isAsync) {
                return
            }
            let remappedMethod = (
                ObliviousNullabilityAnalyzer.RemapToCompilation(
                    upstreamComp,
                    targetMethod.OriginalDefinition
                ) as IMethodSymbol
            )?.OriginalDefinition
            if remappedMethod == nil || targetParameter.Ordinal >= remappedMethod.Parameters.Length {
                return
            }
            let upstreamParam = remappedMethod.Parameters[targetParameter.Ordinal]
            if upstreamParam.Type is INamedTypeSymbol upDel &&
                upDel.DelegateInvokeMethod is {} upInvoke &&
                this.ShouldPromoteDelegateParameterReturn(upstreamParam, upInvoke, isAsync, reportUnsupported: false) {
                return
            }
            this.context.ReportUnsupported(
                argument.Expression,
                "cannot pass a nullable-returning callback to upstream oblivious delegate parameter '${targetParameter.Name}' because its declaring assembly '${targetMethod.ContainingAssembly.Name}' cannot be rewritten from a downstream consumer."
            )
        }

        private func DelegateReturnIsExplicitlyAnnotatedNullable(delegateType ITypeSymbol?, isAsync bool) bool {
            if delegateType is not INamedTypeSymbol named ||
                named.TypeKind != TypeKind.Delegate ||
                named.DelegateInvokeMethod is not{} invoke {
                return false
            }
            let ret ITypeSymbol? = if isAsync {
                if invoke.ReturnType is INamedTypeSymbol taskLike && IsGenericTaskLike(taskLike) {
                    taskLike.TypeArguments[0]
                } else {
                    default(ITypeSymbol?)
                }
            } else {
                invoke.ReturnType
            }
            return ret?.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated
        }

        private func DelegateStorageReturnIsFlowPromotedNullable(
            symbol ISymbol?,
            delegateType INamedTypeSymbol,
            isAsync bool,
            sourceComp Compilation
        ) bool {
            if symbol == nil ||
                !(
                symbol is ILocalSymbol || symbol is IFieldSymbol || symbol is IPropertySymbol || symbol is IMethodSymbol
            ) ||
                !this.IsSystemFuncDelegate(delegateType) {
                return false
            }
            let retPos = if isAsync {
                IndexPosition(delegateType.TypeArguments.Length - 1) + ".0"
            } else {
                IndexPosition(delegateType.TypeArguments.Length - 1)
            }
            var flow ObliviousContainerFlow? = nil
            if this.inProgressContainerFlows.TryGetValue(sourceComp, out var inProgress) {
                flow = inProgress
            } else if this.activeContainerFlowCompilations.Contains(sourceComp) {
                return false
            } else if object.ReferenceEquals(sourceComp, this.context.Compilation) {
                flow = this.ObliviousContainerFlowState()
            } else if this.activeSiblingFlowCompilations.Add(sourceComp) {
                try {
                    flow = ObliviousContainerFlowCache.GetOrCreateValue(this.context.CatalogIdentity).GetValue(
                        sourceComp,
                        (c Compilation) -> this.CollectObliviousContainerFlow(c)
                    )
                } finally {
                    this.activeSiblingFlowCompilations.Remove(sourceComp)
                }
            }
            if flow != nil {
                if DeclaredPositions(flow, symbol)?.Contains(retPos) == true {
                    return true
                }
                if flow.Inferred.TryGetValue(symbol.OriginalDefinition, out var inferred) &&
                    (inferred.Nullable.Contains(retPos) || inferred.Platform.Contains(retPos)) {
                    return true
                }
            }
            if this.SiblingDeclaredContainerPositions(symbol, sourceComp)?.Contains(retPos) == true {
                return true
            }
            return false
        }

        private func ShouldPromoteDelegateParameterReturn(
            symbol IParameterSymbol,
            invoke IMethodSymbol,
            isAsync bool,
            reportUnsupported bool = true
        ) bool {
            let effectiveReturn ITypeSymbol? = if isAsync {
                if invoke.ReturnType is INamedTypeSymbol taskLike && IsGenericTaskLike(taskLike) {
                    taskLike.TypeArguments[0]
                } else {
                    default(ITypeSymbol?)
                }
            } else {
                invoke.ReturnType
            }
            if effectiveReturn == nil ||
                !effectiveReturn.IsReferenceType ||
                effectiveReturn.NullableAnnotation != Microsoft.CodeAnalysis.NullableAnnotation.None ||
                !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(effectiveReturn) {
                return false
            }
            if symbol.ContainingSymbol is not IMethodSymbol ownerMethod ||
                !PartialPartnerAllowsObliviousPromotion(symbol) {
                return false
            }
            let cache = this.GetDelegatePromotionCache()
            let canUseCache = this.activeContainerFlowCompilations.Count == 0
            let isAsyncTag = if isAsync {
                "1"
            } else {
                "0"
            }
            let keySuffix = "#" + symbol.Ordinal.ToString(CultureInfo.InvariantCulture) + ":" + isAsyncTag
            let paramKey = this.SignatureMemberKey(ownerMethod) + keySuffix
            var verdict = (Promote: false, Unsupported: false)
            if !canUseCache || !cache.MethodParamPromotion.TryGetValue(paramKey, out verdict) {
                let rootCompilations = this.DependencyCompilationsFor(ownerMethod)
                let rootGroup = this.CollectMethodSignatureGroup(ownerMethod.OriginalDefinition, rootCompilations)
                let rootNodeKey = this.CanonicalMethodGroupKey(rootGroup) + keySuffix
                let nodes = Dictionary[
                    string,
                    (
                        DeclaringAssembly IAssemblySymbol?,
                        Group List[IMethodSymbol],
                        Ordinal int32,
                        GroupCanChange bool,
                        DirectNullable bool,
                        DirectFixedNonNull bool,
                        DirectBlockedByUnmodifiable bool,
                        IncomingKeys HashSet[string]
                    )
                ](System.StringComparer.Ordinal)
                let nodeOrder = List[string]()
                let queue = Queue[
                    (
                        Key string,
                        Method IMethodSymbol,
                        Group List[IMethodSymbol],
                        Compilations List[CSharpCompilation],
                        Ordinal int32
                    )
                ]()
                queue.Enqueue(
                    (rootNodeKey, ownerMethod.OriginalDefinition, rootGroup, rootCompilations, symbol.Ordinal)
                )
                while queue.Count > 0 {
                    let (curKey, curMethod, curGroup, curCompilations, curOrdinal) = queue.Dequeue()
                    if nodes.ContainsKey(curKey) {
                        continue
                    }
                    var groupCanChange = true
                    for member in curGroup {
                        if curOrdinal >= member.Parameters.Length {
                            groupCanChange = false
                            break
                        }
                        let memberParam = member.Parameters[curOrdinal]
                        if memberParam.Type is not INamedTypeSymbol memberDelegate ||
                            memberDelegate.TypeKind != TypeKind.Delegate ||
                            memberDelegate.DelegateInvokeMethod is not{} memberInvoke {
                            groupCanChange = false
                            break
                        }
                        let memberRet ITypeSymbol? = if isAsync {
                            if memberInvoke.ReturnType is INamedTypeSymbol memberTask && IsGenericTaskLike(memberTask) {
                                memberTask.TypeArguments[0]
                            } else {
                                default(ITypeSymbol?)
                            }
                        } else {
                            memberInvoke.ReturnType
                        }
                        if memberRet == nil || !memberRet.IsReferenceType {
                            groupCanChange = false
                            break
                        }
                        let alreadyAnnotated = memberRet.NullableAnnotation == Microsoft
                            .CodeAnalysis
                            .NullableAnnotation
                            .Annotated
                        if !alreadyAnnotated {
                            if !SymbolEqualityComparer.Default.Equals(
                                member.ContainingAssembly,
                                curMethod.ContainingAssembly
                            ) {
                                // An upstream dependency member cannot be rewritten by a
                                // downstream consumer; only allow promotion if the upstream
                                // assembly already promoted it under its own dependencies.
                                if member.DeclaringSyntaxReferences.IsDefaultOrEmpty ||
                                    !this.ShouldPromoteDelegateParameterReturn(
                                    memberParam,
                                    memberInvoke,
                                    isAsync,
                                    reportUnsupported: false
                                ) {
                                    groupCanChange = false
                                    break
                                }
                            } else if member.DeclaringSyntaxReferences.IsDefaultOrEmpty ||
                                memberRet.NullableAnnotation != Microsoft.CodeAnalysis.NullableAnnotation.None ||
                                !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(memberRet) ||
                                !PartialPartnerAllowsObliviousPromotion(memberParam) {
                                groupCanChange = false
                                break
                            }
                        }
                    }
                    var directNullable = false
                    var directFixedNonNull = false
                    var directBlockedByUnmodifiable = false
                    let incoming = HashSet[string](System.StringComparer.Ordinal)
                    for comp in curCompilations {
                        let targetMethodDefs = HashSet[ISymbol](SymbolEqualityComparer.Default)
                        for member in curGroup {
                            let mapped IMethodSymbol? = if object.ReferenceEquals(comp, this.context.Compilation) &&
                                SymbolEqualityComparer.Default.Equals(member.ContainingAssembly, comp.Assembly) {
                                member
                            } else {
                                (
                                    ObliviousNullabilityAnalyzer.RemapToCompilation(comp, member) as IMethodSymbol
                                )?.OriginalDefinition
                            }
                            if mapped != nil {
                                targetMethodDefs.Add(mapped)
                            }
                        }
                        if targetMethodDefs.Count == 0 {
                            continue
                        }
                        for root in TranslationContext.GetEffectiveSyntaxRoots(comp) {
                            let model = TranslationContext.GetEffectiveSemanticModel(comp, root.SyntaxTree)
                            for node in TranslationContext.GetEffectiveNodes(root, comp) {
                                if node is ArgumentSyntax argument {
                                    if model.GetOperation(argument) is not IArgumentOperation argOp ||
                                        argOp.Parameter == nil {
                                        continue
                                    }
                                    let argParam = argOp.Parameter!!
                                    if argParam.Ordinal != curOrdinal ||
                                        argParam.ContainingSymbol is not IMethodSymbol calledMethod ||
                                        !targetMethodDefs.Contains(calledMethod.OriginalDefinition) {
                                        continue
                                    }
                                    let argExpr = Unparenthesize(argument.Expression)
                                    if argExpr == nil || IsNullOrDefaultLiteral(argExpr) {
                                        continue
                                    }
                                    if model.GetSymbolInfo(argExpr).Symbol is IParameterSymbol argParamSym &&
                                        argParamSym.ContainingSymbol is IMethodSymbol argOwnerMethod {
                                        if this.DelegateReturnIsExplicitlyAnnotatedNullable(argParamSym.Type, isAsync) {
                                            directNullable = true
                                        } else if argOwnerMethod.AssociatedSymbol is IEventSymbol argEvent {
                                            let argEventKey = this.SignatureMemberKey(argEvent)
                                            if !this.activeEventPromotionKeys.Contains(argEventKey) {
                                                if this.ObliviousTaskEventHasPromotedNullableResult(argEvent) {
                                                    directNullable = true
                                                } else if isAsync {
                                                    directFixedNonNull = true
                                                }
                                            }
                                        } else if argParamSym.Type is INamedTypeSymbol argDelegate &&
                                            this.IsSystemFuncDelegate(argDelegate) &&
                                            argDelegate.DelegateInvokeMethod is {} argInvoke {
                                            let argRet ITypeSymbol? = if isAsync {
                                                if argInvoke.ReturnType is INamedTypeSymbol argTask &&
                                                    IsGenericTaskLike(argTask) {
                                                    argTask.TypeArguments[0]
                                                } else {
                                                    default(ITypeSymbol?)
                                                }
                                            } else {
                                                argInvoke.ReturnType
                                            }
                                            if argRet != nil &&
                                                argRet.IsReferenceType &&
                                                argRet.NullableAnnotation == Microsoft
                                                .CodeAnalysis
                                                .NullableAnnotation
                                                .None &&
                                                CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(argRet) &&
                                                PartialPartnerAllowsObliviousPromotion(argParamSym) {
                                                let argSuffix = "#" + argParamSym.Ordinal.ToString(
                                                    CultureInfo.InvariantCulture
                                                ) +
                                                    ":" +
                                                    isAsyncTag
                                                let argMemberKey = this.SignatureMemberKey(argOwnerMethod) + argSuffix
                                                if canUseCache && cache.MethodParamPromotion.TryGetValue(
                                                    argMemberKey,
                                                    out var argCached
                                                ) {
                                                    if argCached.Promote {
                                                        directNullable = true
                                                    } else if isAsync {
                                                        if argCached.Unsupported {
                                                            directBlockedByUnmodifiable = true
                                                        } else {
                                                            directFixedNonNull = true
                                                        }
                                                    }
                                                } else {
                                                    let argCompilations = this.DependencyCompilationsFor(argOwnerMethod)
                                                    let argGroup = this.CollectMethodSignatureGroup(
                                                        argOwnerMethod.OriginalDefinition,
                                                        argCompilations
                                                    )
                                                    let argNodeKey = this.CanonicalMethodGroupKey(argGroup) + argSuffix
                                                    incoming.Add(argNodeKey)
                                                    if !nodes.ContainsKey(argNodeKey) {
                                                        queue.Enqueue(
                                                            (
                                                                argNodeKey,
                                                                argOwnerMethod.OriginalDefinition,
                                                                argGroup,
                                                                argCompilations,
                                                                argParamSym.Ordinal
                                                            )
                                                        )
                                                    }
                                                }
                                            } else if isAsync {
                                                directFixedNonNull = true
                                            }
                                        } else if isAsync {
                                            directFixedNonNull = true
                                        }
                                        continue
                                    }
                                    let argReturnsNullable = this.DelegateArgumentReturnsNullable(
                                        argExpr,
                                        model,
                                        isAsync
                                    )
                                    if argReturnsNullable {
                                        directNullable = true
                                    } else if isAsync && this.DelegateArgumentHasFixedNonNullTaskReturn(
                                        argExpr,
                                        model
                                    ) {
                                        directFixedNonNull = true
                                    }
                                } else if groupCanChange && node is SimpleNameSyntax name && model.GetSymbolInfo(name)
                                    .Symbol is IMethodSymbol usedMethod &&
                                    targetMethodDefs.Contains(usedMethod.OriginalDefinition) {
                                    // Check whether any owning-method group member is converted to a
                                    // delegate (`Action<Func<Task<string>>> saved = Run`) whose target
                                    // parameter contract does not already admit a nullable task return.
                                    if !this.IsDirectMethodInvocationOrNameOf(name, model, out var expr) &&
                                        !this.MethodGroupTargetAdmitsNullableReturn(expr, model, curOrdinal, isAsync) {
                                        groupCanChange = false
                                    }
                                }
                            }
                        }
                    }
                    nodes.Add(
                        curKey,
                        (
                            curMethod.ContainingAssembly,
                            curGroup,
                            curOrdinal,
                            groupCanChange,
                            directNullable,
                            directFixedNonNull,
                            directBlockedByUnmodifiable,
                            incoming
                        )
                    )
                    nodeOrder.Add(curKey)
                }

                // Resolve forwarding cycles (self-recursive and mutually recursive calls) to a
                // fixed point across the closed reachable subgraph before caching any verdict.
                let nullable = HashSet[string](System.StringComparer.Ordinal)
                for key in nodeOrder {
                    if nodes[key].DirectNullable {
                        nullable.Add(key)
                    }
                }
                var changed = true
                while changed {
                    changed = false
                    for key in nodeOrder {
                        if nullable.Contains(key) {
                            continue
                        }
                        for src in nodes[key].IncomingKeys {
                            if nullable.Contains(src) {
                                nullable.Add(key)
                                changed = true
                                break
                            }
                        }
                    }
                }

                let blockedFixed = HashSet[string](System.StringComparer.Ordinal)
                let blockedUnmod = HashSet[string](System.StringComparer.Ordinal)
                for key in nodeOrder {
                    let entry = nodes[key]
                    if !nullable.Contains(key) || entry.DirectFixedNonNull {
                        blockedFixed.Add(key)
                    } else if !entry.GroupCanChange || entry.DirectBlockedByUnmodifiable {
                        blockedUnmod.Add(key)
                    }
                }
                if isAsync {
                    changed = true
                    while changed {
                        changed = false
                        for key in nodeOrder {
                            if blockedFixed.Contains(key) {
                                continue
                            }
                            for src in nodes[key].IncomingKeys {
                                if blockedFixed.Contains(src) {
                                    blockedFixed.Add(key)
                                    blockedUnmod.Remove(key)
                                    changed = true
                                    break
                                }
                            }
                        }
                    }
                    changed = true
                    while changed {
                        changed = false
                        for key in nodeOrder {
                            if !nullable.Contains(key) || blockedFixed.Contains(key) || blockedUnmod.Contains(key) {
                                continue
                            }
                            for src in nodes[key].IncomingKeys {
                                if blockedUnmod.Contains(src) {
                                    blockedUnmod.Add(key)
                                    changed = true
                                    break
                                }
                            }
                        }
                    }
                }

                for key in nodeOrder {
                    let entry = nodes[key]
                    let nodeVerdict = if !nullable.Contains(key) || blockedFixed.Contains(key) {
                        (false, false)
                    } else if blockedUnmod.Contains(key) {
                        (false, true)
                    } else {
                        (true, false)
                    }
                    if key == rootNodeKey {
                        verdict = nodeVerdict
                    }
                    if canUseCache {
                        let nodeSuffix = "#" + entry.Ordinal.ToString(CultureInfo.InvariantCulture) + ":" + isAsyncTag
                        for member in entry.Group {
                            if SymbolEqualityComparer.Default.Equals(
                                member.ContainingAssembly,
                                entry.DeclaringAssembly
                            ) {
                                let memberKey = this.SignatureMemberKey(member) + nodeSuffix
                                cache.MethodParamPromotion.TryAdd(memberKey, nodeVerdict)
                            }
                        }
                    }
                }
            }
            if verdict.Unsupported && reportUnsupported {
                this.context.ReportUnsupportedOnce(
                    "delegate-param:" + paramKey,
                    symbol.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax(),
                    "cannot promote oblivious delegate parameter '${symbol.Name}' to a nullable return contract because its override, interface, or method-group contract includes an unmodifiable member."
                )
            }
            return verdict.Promote
        }

        private func DelegateArgumentReturnsNullable(
            expression ExpressionSyntax,
            model SemanticModel,
            isAsync bool
        ) bool {
            if expression is AnonymousFunctionExpressionSyntax lambda {
                let lambdaIsAsync = lambda.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword)
                for result in LambdaResults(lambda) {
                    if isAsync && !lambdaIsAsync {
                        if this.TaskExpressionHasPromotedNullableResult(result, model) {
                            return true
                        }
                    } else if this.ExpressionReturnsNullableInOblivious(result, model) {
                        return true
                    }
                }
                return false
            }
            if this.TryGetMethodGroupSymbol(expression, model, out var methodGroup) && methodGroup != nil {
                return if isAsync {
                    this.TaskReturningMethodHasPromotedNullableResult(methodGroup)
                } else {
                    methodGroup.ReturnType.IsReferenceType &&
                        (
                        methodGroup
                            .ReturnType
                            .NullableAnnotation == Microsoft
                            .CodeAnalysis
                            .NullableAnnotation
                            .Annotated ||
                            (
                            methodGroup
                                .ReturnType
                                .NullableAnnotation == Microsoft
                                .CodeAnalysis
                                .NullableAnnotation
                                .None &&
                                ObliviousNullabilityAnalyzer.IsTainted(
                                this.context.Compilation,
                                methodGroup,
                                this.context.SiblingCompilations
                            )
                        )
                    )
                }
            }
            let exprType = model.GetTypeInfo(expression).Type
            if this.DelegateReturnIsExplicitlyAnnotatedNullable(exprType, isAsync) {
                return true
            }
            let sym = model.GetSymbolInfo(expression).Symbol
            if sym is IParameterSymbol paramSym &&
                paramSym.Type is INamedTypeSymbol paramDelegate &&
                this.IsSystemFuncDelegate(paramDelegate) && paramDelegate.DelegateInvokeMethod is {} paramInvoke {
                if this.DelegateReturnIsExplicitlyAnnotatedNullable(paramDelegate, isAsync) {
                    return true
                }
                return this.ShouldPromoteDelegateParameterReturn(
                    paramSym,
                    paramInvoke,
                    isAsync,
                    reportUnsupported: false
                )
            }
            if (
                sym is ILocalSymbol ||
                    sym is IFieldSymbol ||
                    sym is IPropertySymbol ||
                    (sym is IMethodSymbol && expression is InvocationExpressionSyntax)
            ) &&
                exprType is INamedTypeSymbol storageDelegate &&
                this.DelegateStorageReturnIsFlowPromotedNullable(sym, storageDelegate, isAsync, model.Compilation) {
                return true
            }
            if isAsync && sym is IEventSymbol rhsEvent {
                let rhsEventKey = this.SignatureMemberKey(rhsEvent)
                if !this.activeEventPromotionKeys.Contains(rhsEventKey) &&
                    this.ObliviousTaskEventHasPromotedNullableResult(rhsEvent) {
                    return true
                }
            }
            return false
        }

        private func DelegateArgumentHasFixedNonNullTaskReturn(expression ExpressionSyntax, model SemanticModel) bool {
            if expression is AnonymousFunctionExpressionSyntax lambda {
                if lambda.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword) {
                    return false
                }
                for result in LambdaResults(lambda) {
                    if !IsNullOrDefaultLiteral(result) && !this.TaskExpressionHasPromotedNullableResult(result, model) {
                        return true
                    }
                }
                return false
            }
            if this.TryGetMethodGroupSymbol(expression, model, out var methodGroup) && methodGroup != nil {
                return !this.TaskReturningMethodHasPromotedNullableResult(methodGroup)
            }
            let exprType = model.GetTypeInfo(expression).Type
            if this.DelegateReturnIsExplicitlyAnnotatedNullable(exprType, isAsync: true) {
                return false
            }
            let sym = model.GetSymbolInfo(expression).Symbol
            if sym is IParameterSymbol paramSym &&
                paramSym.Type is INamedTypeSymbol paramDelegate &&
                this.IsSystemFuncDelegate(paramDelegate) &&
                paramDelegate.DelegateInvokeMethod is {} paramInvoke &&
                paramInvoke.ReturnType is INamedTypeSymbol paramTask &&
                IsGenericTaskLike(paramTask) {
                if this.DelegateReturnIsExplicitlyAnnotatedNullable(paramDelegate, isAsync: true) {
                    return false
                }
                if this.ShouldPromoteDelegateParameterReturn(
                    paramSym,
                    paramInvoke,
                    isAsync: true,
                    reportUnsupported: false
                ) {
                    return false
                }
            }
            if (
                sym is ILocalSymbol ||
                    sym is IFieldSymbol ||
                    sym is IPropertySymbol ||
                    (sym is IMethodSymbol && expression is InvocationExpressionSyntax)
            ) &&
                exprType is INamedTypeSymbol storageDelegate &&
                this.DelegateStorageReturnIsFlowPromotedNullable(
                sym,
                storageDelegate,
                isAsync: true,
                model.Compilation
            ) {
                return false
            }
            if sym is IEventSymbol rhsEvent {
                let rhsEventKey = this.SignatureMemberKey(rhsEvent)
                if this.activeEventPromotionKeys.Contains(rhsEventKey) ||
                    this.ObliviousTaskEventHasPromotedNullableResult(rhsEvent) {
                    return false
                }
            }
            return true
        }

        private func TaskExpressionHasPromotedNullableResult(expression ExpressionSyntax, model SemanticModel) bool {
            let unwrapped = Unparenthesize(expression)
            if unwrapped == nil {
                return false
            }
            if model.GetTypeInfo(unwrapped).Type is INamedTypeSymbol taskType &&
                IsGenericTaskLike(taskType) &&
                taskType.TypeArguments[0].NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                return true
            }
            if unwrapped is InvocationExpressionSyntax invocation && model.GetSymbolInfo(invocation)
                .Symbol is IMethodSymbol invoked {
                return this.TaskReturningMethodHasPromotedNullableResult(invoked)
            }
            return false
        }

        private func TaskReturningMethodHasPromotedNullableResult(method IMethodSymbol) bool {
            let unreduced = method.ReducedFrom ?? method
            if unreduced.ReturnType is not INamedTypeSymbol taskType || !IsGenericTaskLike(taskType) {
                return false
            }
            let inner = taskType.TypeArguments[0]
            if inner.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                return true
            }
            return this.AwaitedReturnIsTainted(inner, unreduced)
        }

        private func ExpressionReturnsNullableInOblivious(expression ExpressionSyntax, model SemanticModel) bool {
            let unwrapped = Unparenthesize(expression)
            if unwrapped == nil {
                return false
            }
            if IsNullOrDefaultLiteral(unwrapped) {
                return true
            }
            if unwrapped is ConditionalExpressionSyntax conditional {
                return this.ExpressionReturnsNullableInOblivious(conditional.WhenTrue, model) ||
                    this.ExpressionReturnsNullableInOblivious(conditional.WhenFalse, model)
            }
            let typeInfo = model.GetTypeInfo(unwrapped)
            let exprType ITypeSymbol? = typeInfo.Type
            if typeInfo.Nullability.FlowState == Microsoft.CodeAnalysis.NullableFlowState.MaybeNull ||
                exprType?.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                return true
            }
            if exprType?.IsReferenceType == true &&
                exprType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.None &&
                model.GetSymbolInfo(unwrapped).Symbol is {} sym {
                return ObliviousNullabilityAnalyzer.IsTainted(
                    this.context.Compilation,
                    sym,
                    this.context.SiblingCompilations
                )
            }
            return false
        }

        private func ObliviousTaskEventHasPromotedNullableResult(
            symbol IEventSymbol?,
            reportUnsupported bool = false
        ) bool {
            if !this.IsObliviousCompilation() ||
                symbol == nil ||
                symbol.Type is not INamedTypeSymbol delegateType ||
                !this.IsSystemFuncDelegate(delegateType) ||
                delegateType.DelegateInvokeMethod is not{} invoke ||
                invoke.ReturnType is not INamedTypeSymbol taskLike ||
                !IsGenericTaskLike(taskLike) {
                return false
            }
            let inner = taskLike.TypeArguments[0]
            if !inner.IsReferenceType ||
                inner.NullableAnnotation != Microsoft.CodeAnalysis.NullableAnnotation.None ||
                !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(inner) {
                return false
            }
            let cache = this.GetDelegatePromotionCache()
            let canUseCache = this.activeContainerFlowCompilations.Count == 0
            let eventKey = this.SignatureMemberKey(symbol)
            var verdict = (Promote: false, Unsupported: false)
            if !canUseCache || !cache.EventPromotion.TryGetValue(eventKey, out verdict) {
                if !this.activeEventPromotionKeys.Add(eventKey) {
                    return false
                }
                try {
                    let compilations = this.AllSignatureCompilations()
                    let rootGroup = this.CollectEventSignatureGroup(symbol.OriginalDefinition, compilations)
                    let rootNodeKey = this.CanonicalEventGroupKey(rootGroup)
                    let nodes = Dictionary[
                        string,
                        (
                            Group List[IEventSymbol],
                            GroupCanChange bool,
                            DirectNullable bool,
                            DirectFixedNonNull bool,
                            DirectBlockedByUnmodifiable bool,
                            IncomingKeys HashSet[string]
                        )
                    ](System.StringComparer.Ordinal)
                    let nodeOrder = List[string]()
                    let queue = Queue[(Key string, Group List[IEventSymbol])]()
                    queue.Enqueue((rootNodeKey, rootGroup))
                    while queue.Count > 0 {
                        let (curKey, curGroup) = queue.Dequeue()
                        if nodes.ContainsKey(curKey) {
                            continue
                        }
                        var groupCanChange = true
                        for member in curGroup {
                            if member.Type is not INamedTypeSymbol memberDelegate || !this.IsSystemFuncDelegate(
                                memberDelegate
                            ) ||
                                memberDelegate.DelegateInvokeMethod is not{} memberInvoke ||
                                memberInvoke.ReturnType is not INamedTypeSymbol memberTask ||
                                !IsGenericTaskLike(memberTask) {
                                groupCanChange = false
                                break
                            }
                            let memberInner = memberTask.TypeArguments[0]
                            if !memberInner.IsReferenceType {
                                groupCanChange = false
                                break
                            }
                            let alreadyAnnotated = memberInner.NullableAnnotation == Microsoft
                                .CodeAnalysis
                                .NullableAnnotation
                                .Annotated
                            if !alreadyAnnotated {
                                if member.DeclaringSyntaxReferences.IsDefaultOrEmpty ||
                                    memberInner.NullableAnnotation != Microsoft.CodeAnalysis.NullableAnnotation.None ||
                                    !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(memberInner) {
                                    groupCanChange = false
                                    break
                                }
                            }
                            if !this.CustomEventAccessorStorageCanPromote(member, compilations) {
                                groupCanChange = false
                                break
                            }
                        }
                        var directNullable = false
                        var directFixedNonNull = false
                        var directBlockedByUnmodifiable = false
                        let incoming = HashSet[string](System.StringComparer.Ordinal)
                        for comp in compilations {
                            let targetEventDefs = HashSet[ISymbol](SymbolEqualityComparer.Default)
                            for member in curGroup {
                                let mapped IEventSymbol? = if object.ReferenceEquals(comp, this.context.Compilation) &&
                                    SymbolEqualityComparer.Default.Equals(member.ContainingAssembly, comp.Assembly) {
                                    member
                                } else {
                                    (
                                        ObliviousNullabilityAnalyzer.RemapToCompilation(comp, member) as IEventSymbol
                                    )?.OriginalDefinition
                                }
                                if mapped != nil {
                                    targetEventDefs.Add(mapped)
                                }
                            }
                            if targetEventDefs.Count == 0 {
                                continue
                            }
                            for root in TranslationContext.GetEffectiveSyntaxRoots(comp) {
                                let model = TranslationContext.GetEffectiveSemanticModel(comp, root.SyntaxTree)
                                for assignment in TranslationContext.GetEffectiveNodes(root, comp)
                                    .OfType[AssignmentExpressionSyntax]() {
                                    if !assignment.IsKind(SyntaxKind.AddAssignmentExpression) && !assignment.IsKind(
                                        SyntaxKind.SubtractAssignmentExpression
                                    ) {
                                        continue
                                    }
                                    if model.GetSymbolInfo(assignment.Left).Symbol is not IEventSymbol targetEvent ||
                                        !targetEventDefs.Contains(targetEvent.OriginalDefinition) {
                                        continue
                                    }
                                    let rhs = Unparenthesize(assignment.Right)
                                    if rhs == nil || IsNullOrDefaultLiteral(rhs) {
                                        continue
                                    }
                                    if model.GetSymbolInfo(rhs).Symbol is IParameterSymbol rhsParam &&
                                        rhsParam.ContainingSymbol is IMethodSymbol rhsAccessor &&
                                        rhsAccessor.AssociatedSymbol is IEventSymbol rhsEvent &&
                                        targetEventDefs.Contains(rhsEvent.OriginalDefinition) {
                                        continue
                                    }
                                    if !this.TryGetMethodGroupSymbol(rhs, model, out _) && model.GetSymbolInfo(rhs)
                                        .Symbol is IEventSymbol srcEvent {
                                        if this.DelegateReturnIsExplicitlyAnnotatedNullable(
                                            srcEvent.Type,
                                            isAsync: true
                                        ) {
                                            directNullable = true
                                        } else if srcEvent.Type is INamedTypeSymbol srcDelegate &&
                                            this.IsSystemFuncDelegate(srcDelegate) &&
                                            srcDelegate.DelegateInvokeMethod is {} srcInvoke &&
                                            srcInvoke.ReturnType is INamedTypeSymbol srcTask &&
                                            IsGenericTaskLike(srcTask) &&
                                            srcTask.TypeArguments[0].IsReferenceType &&
                                            srcTask
                                            .TypeArguments[0]
                                            .NullableAnnotation == Microsoft
                                            .CodeAnalysis
                                            .NullableAnnotation
                                            .None &&
                                            CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(
                                            srcTask.TypeArguments[0]
                                        ) {
                                            let srcEventKey = this.SignatureMemberKey(srcEvent)
                                            if canUseCache && cache.EventPromotion.TryGetValue(
                                                srcEventKey,
                                                out var srcCached
                                            ) {
                                                if srcCached.Promote {
                                                    directNullable = true
                                                } else if srcCached.Unsupported {
                                                    directBlockedByUnmodifiable = true
                                                } else {
                                                    directFixedNonNull = true
                                                }
                                            } else {
                                                let srcGroup = this.CollectEventSignatureGroup(
                                                    srcEvent.OriginalDefinition,
                                                    compilations
                                                )
                                                let srcNodeKey = this.CanonicalEventGroupKey(srcGroup)
                                                incoming.Add(srcNodeKey)
                                                if !nodes.ContainsKey(srcNodeKey) {
                                                    queue.Enqueue((srcNodeKey, srcGroup))
                                                }
                                            }
                                        } else {
                                            directFixedNonNull = true
                                        }
                                        continue
                                    }
                                    if this.DelegateArgumentReturnsNullable(rhs, model, isAsync: true) {
                                        directNullable = true
                                    } else if this.DelegateArgumentHasFixedNonNullTaskReturn(rhs, model) {
                                        directFixedNonNull = true
                                    }
                                }
                            }
                        }
                        nodes.Add(
                            curKey,
                            (
                                curGroup,
                                groupCanChange,
                                directNullable,
                                directFixedNonNull,
                                directBlockedByUnmodifiable,
                                incoming
                            )
                        )
                        nodeOrder.Add(curKey)
                    }

                    // Resolve event-forwarding cycles (`A += B; B += A;`) to a fixed point across
                    // the closed reachable subgraph before caching any verdict.
                    let nullable = HashSet[string](System.StringComparer.Ordinal)
                    for key in nodeOrder {
                        if nodes[key].DirectNullable {
                            nullable.Add(key)
                        }
                    }
                    var changed = true
                    while changed {
                        changed = false
                        for key in nodeOrder {
                            if nullable.Contains(key) {
                                continue
                            }
                            for src in nodes[key].IncomingKeys {
                                if nullable.Contains(src) {
                                    nullable.Add(key)
                                    changed = true
                                    break
                                }
                            }
                        }
                    }

                    let blockedFixed = HashSet[string](System.StringComparer.Ordinal)
                    let blockedUnmod = HashSet[string](System.StringComparer.Ordinal)
                    for key in nodeOrder {
                        let entry = nodes[key]
                        if !nullable.Contains(key) || entry.DirectFixedNonNull {
                            blockedFixed.Add(key)
                        } else if !entry.GroupCanChange || entry.DirectBlockedByUnmodifiable {
                            blockedUnmod.Add(key)
                        }
                    }
                    changed = true
                    while changed {
                        changed = false
                        for key in nodeOrder {
                            if blockedFixed.Contains(key) {
                                continue
                            }
                            for src in nodes[key].IncomingKeys {
                                if blockedFixed.Contains(src) {
                                    blockedFixed.Add(key)
                                    blockedUnmod.Remove(key)
                                    changed = true
                                    break
                                }
                            }
                        }
                    }
                    changed = true
                    while changed {
                        changed = false
                        for key in nodeOrder {
                            if !nullable.Contains(key) || blockedFixed.Contains(key) || blockedUnmod.Contains(key) {
                                continue
                            }
                            for src in nodes[key].IncomingKeys {
                                if blockedUnmod.Contains(src) {
                                    blockedUnmod.Add(key)
                                    changed = true
                                    break
                                }
                            }
                        }
                    }

                    for key in nodeOrder {
                        let entry = nodes[key]
                        let nodeVerdict = if !nullable.Contains(key) || blockedFixed.Contains(key) {
                            (false, false)
                        } else if blockedUnmod.Contains(key) {
                            (false, true)
                        } else {
                            (true, false)
                        }
                        if key == rootNodeKey {
                            verdict = nodeVerdict
                        }
                        if canUseCache {
                            for member in entry.Group {
                                let memberKey = this.SignatureMemberKey(member)
                                cache.EventPromotion.TryAdd(memberKey, nodeVerdict)
                            }
                        }
                    }
                } finally {
                    this.activeEventPromotionKeys.Remove(eventKey)
                }
            }
            if verdict.Unsupported && reportUnsupported {
                this.context.ReportUnsupportedOnce(
                    "event:" + eventKey,
                    symbol.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax(),
                    "cannot promote oblivious event '${symbol.Name}' to a nullable task return contract because its override or interface group includes an unmodifiable member."
                )
            }
            return verdict.Promote
        }

        private func PromoteObliviousTaskEventType(type GTypeReference?, symbol IEventSymbol?) GTypeReference? {
            if type == nil || !this.ObliviousTaskEventHasPromotedNullableResult(symbol, reportUnsupported: true) {
                return type
            }
            if type is NamedTypeReference named && named.TypeArguments.Count > 0 {
                let lastIndex = named.TypeArguments.Count - 1
                if named.TypeArguments[lastIndex] is NamedTypeReference taskRef &&
                    taskRef.TypeArguments.Count == 1 &&
                    !taskRef.TypeArguments[0].IsNullable {
                    let updatedTask = NamedTypeReference(
                        taskRef.Name,
                        []GTypeReference{MakeNullable(taskRef.TypeArguments[0])!!}
                    ){IsNullable = taskRef.IsNullable}
                    let updatedArgs = List[GTypeReference](named.TypeArguments)
                    updatedArgs[lastIndex] = updatedTask
                    return NamedTypeReference(named.Name, updatedArgs){IsNullable = named.IsNullable}
                }
            } else if type is ArrowTypeReference arrow &&
                arrow.IsAsync &&
                arrow.ReturnTypes.Count == 1 &&
                !arrow.ReturnTypes[0].IsNullable {
                return ArrowTypeReference(
                    arrow.ParameterTypes,
                    []GTypeReference{MakeNullable(arrow.ReturnTypes[0])!!},
                    true
                ){IsNullable = arrow.IsNullable}
            }
            return type
        }

        // Issue #3682: the element type of an array / slice literal that
        // literally writes `null` (or `default`) into a NON-nullable reference
        // element. C# accepts the write — the literal sits in an oblivious file
        // (`test/Core.Tests` has no `<Nullable>` setting), or its element type
        // was inferred from an oblivious/unannotated target — but G#'s element
        // type is genuinely non-nullable and gsc rejects the `nil` (GS0155,
        // `Cannot convert type 'nil' to 'object'`).
        //
        // The right repair is the DECLARATION, not the value: the `nil` really
        // is nil, so `!!` would turn a clean C# `new object[] { a, null }` into
        // a runtime throw. A literal's element type is inferred AT the literal
        // rather than pinned by a declaration, so widening it to `T?` is both
        // faithful and local — the array genuinely holds a nil.
        //
        // Restricted to reference elements whose annotation is not already
        // `Annotated` (those already render `T?`); value-typed elements never
        // receive a `nil` in the first place.
        //
        // Issue #3848 (family B) adds a THIRD source of evidence, and it is the
        // one that is not local to the literal: the DECLARATION this literal is
        // written into may itself have had its element slot promoted (see
        // `PromoteArrayElementIfGeneratedNullElement`). When it has, the literal
        // must widen WITH it whether or not this particular literal contains a
        // maybe-null element — a `[]object` literal does not convert to a
        // `[]object?` slot (gsc GS0155), so promoting the declaration and
        // leaving a second write's literal narrow would stop the project
        // compiling. Symmetry, not extra permissiveness: the decision is the
        // declaration's, taken once, and every write of it follows.
        private func PromoteElementTypeForNullElements(
            mappedElementType GTypeReference?,
            elementTypeSymbol ITypeSymbol?,
            elements IEnumerable[ExpressionSyntax],
            literal ExpressionSyntax? = nil
        ) GTypeReference? {
            // Issue #5541: the positions that oblivious container storage and the
            // elements give the literal's element type, nested positions included.
            var elementType GTypeReference? = if literal != nil {
                this.PromoteObliviousArrayElement(mappedElementType, elementTypeSymbol, literal)
            } else {
                mappedElementType
            }
            if literal != nil {
                let (sink, position) = this.ResolveArrayStorageSink(literal)
                elementType = this.PromoteTupleTypeArguments(
                    elementType,
                    elementTypeSymbol,
                    sink,
                    position
                        .Split('.')
                        .Select((index string) -> int32.Parse(index, CultureInfo.InvariantCulture))
                        .ToList()
                )
            }
            if literal is ImplicitArrayCreationExpressionSyntax implicitArray {
                elementType = this.PromoteInferredDelegateArrayElementType(
                    elementType,
                    elementTypeSymbol,
                    implicitArray
                )
            } else if (literal is ArrayCreationExpressionSyntax || literal is CollectionExpressionSyntax) &&
                this.TryGetAssignedInferredArrayInitializer(literal, out var lhsDepthOffset) is {} assignedInitArray {
                let initComponent = this.GetImplicitArrayComponent(assignedInitArray)
                elementType = this.PromoteImplicitArrayLevel(
                    elementType,
                    elementTypeSymbol,
                    assignedInitArray,
                    initComponent.Levels,
                    initComponent.Depth + lhsDepthOffset
                )
            }
            if elementType == nil ||
                elementType.IsNullable ||
                !(elementTypeSymbol != nil && elementTypeSymbol.IsReferenceType == true) {
                return elementType
            }
            if elementTypeSymbol.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                return MakeNullable(elementType)
            }
            if literal != nil &&
                (
                this.IsGeneratedArrayElementPromotedSink(this.ResolveValueSink(literal)) ||
                    this.IsWidenedArrayCreationElement(literal)
            ) {
                return MakeNullable(elementType)
            }
            for element in elements {
                let projectedElement ITypeSymbol? = if !(literal is ImplicitArrayCreationExpressionSyntax) ||
                    element == nil {
                    default(ITypeSymbol?)
                } else {
                    this.GetManagedReferenceArrayProjectedExpressionType(element)
                }
                if element != nil &&
                    (
                    this.IsNullPreservingElementExpression(element, this.context.SemanticModel) ||
                        this.IsNullDataRowRead(element) ||
                        (
                        projectedElement != nil &&
                            projectedElement.IsReferenceType == true &&
                            projectedElement.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated
                    )
                ) {
                    return MakeNullable(elementType)
                }
            }
            return elementType
        }

        // Issue #3848 (family B): the DECLARATION half. A generated
        // `object[] Arguments` written `[uri, range.Start]` with a maybe-null
        // `uri` renders `[]object?` — the ELEMENT is widened, never the array
        // (ADR-0132: `[]?T` is the nullable array, `[]T?` the element-nullable
        // one, and it is a value in the array that is null here, not the array).
        //
        // Stated in full on
        // `ObliviousNullabilityAnalyzer.IsGeneratedArrayElementAssignedNull`.
        // This is #3676/#3851's rule — "in generated code the compiler
        // suppressed its nullable diagnostics, so believe the write rather than
        // the annotation it never checked" — read at element granularity. It is
        // NOT #3930's forwarding rule: no promotion propagates along any edge
        // here, and the value written is an ordinary compiler-CHECKED `string?`
        // parameter that `IsPromotedByPureForwarding` rejects outright.
        //
        // The generated restriction is the whole safety boundary, exactly as it
        // is for #3676: a hand-authored `object[]` sink keeps its non-null
        // element type and its element keeps the `!!`, because there the
        // compiler really did check the write (CS8601).
        private func PromoteArrayElementIfGeneratedNullElement(type GTypeReference?, symbol ISymbol) GTypeReference? {
            let declared = ObliviousNullabilityAnalyzer.SymbolValueType(symbol)
            if type == nil || declared is not IArrayTypeSymbol {
                return type
            }
            let positions = HashSet[string](StringComparer.Ordinal)
            var current ITypeSymbol = declared
            var position = "0"
            while current is IArrayTypeSymbol array {
                if this.IsWidenedArrayElementStorage(symbol, position) ||
                    (position == "0" && this.IsGeneratedArrayElementPromotedSink(symbol)) {
                    positions.Add(position)
                }
                current = array.ElementType
                position = JoinPosition(position, "0")
            }
            return PromoteNestedPositions(type, declared, positions, "")
        }

        private func ResolveArrayStorageSink(value ExpressionSyntax?)(Sink ISymbol?, ElementPosition string) {
            if value == nil {
                return (nil, "0")
            }
            var node ExpressionSyntax = value
            let steps = List[(IsArray bool, Index int32)]{(true, 0)}
            while true {
                if node.Parent is (ParenthesizedExpressionSyntax or CastExpressionSyntax or CheckedExpressionSyntax) ||
                    (
                    node.Parent is PostfixUnaryExpressionSyntax suppress && suppress.IsKind(
                        SyntaxKind.SuppressNullableWarningExpression
                    )
                ) {
                    node = cast[ExpressionSyntax](node.Parent)
                    continue
                }
                if node.Parent is ConditionalExpressionSyntax conditional &&
                    (conditional.WhenTrue == node || conditional.WhenFalse == node) {
                    node = conditional
                    continue
                }
                if node.Parent is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) &&
                    (coalesce.Left == node || coalesce.Right == node) {
                    node = coalesce
                    continue
                }
                if node.Parent is SwitchExpressionArmSyntax arm &&
                    arm.Expression == node &&
                    arm.Parent is SwitchExpressionSyntax switchExpression {
                    node = switchExpression
                    continue
                }
                if node is InitializerExpressionSyntax &&
                    node.Parent is (ArrayCreationExpressionSyntax or ImplicitArrayCreationExpressionSyntax) {
                    node = cast[ExpressionSyntax](node.Parent)
                    continue
                }
                if node.Parent is InitializerExpressionSyntax initializer && initializer.IsKind(
                    SyntaxKind.ArrayInitializerExpression
                ) {
                    var outer = initializer
                    while outer.Parent is InitializerExpressionSyntax dimension && dimension.IsKind(
                        SyntaxKind.ArrayInitializerExpression
                    ) {
                        outer = dimension
                    }
                    steps.Insert(0, (true, 0))
                    node = outer
                    continue
                }
                if node.Parent is ArgumentSyntax{Parent: TupleExpressionSyntax tuple} argument {
                    let index = tuple.Arguments.IndexOf(argument)
                    if index >= 0 {
                        steps.Insert(0, (false, index))
                        node = tuple
                        continue
                    }
                }
                break
            }
            let (sink, prefix) = this.DirectValueSink(node)
            var current ITypeSymbol? = ObliviousNullabilityAnalyzer.TuplePositionType(sink, prefix)
            var position = prefix
            for (isArray, index) in steps {
                while current is INamedTypeSymbol nullableNamed &&
                    nullableNamed.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T &&
                    nullableNamed.TypeArguments.Length == 1 {
                    position = JoinPosition(position, "0")
                    current = nullableNamed.TypeArguments[0]
                }
                position = JoinPosition(position, index.ToString(CultureInfo.InvariantCulture))
                if isArray {
                    current = (current as IArrayTypeSymbol)?.ElementType
                } else if current is INamedTypeSymbol{IsTupleType: true} tuple &&
                    index >= 0 &&
                    index < tuple.TupleElements.Length {
                    current = tuple.TupleElements[index].Type
                } else {
                    current = nil
                }
            }
            return (sink, position)
        }

        private func IsWidenedArrayCreationElement(value ExpressionSyntax?) bool {
            let (sink, elementPosition) = this.ResolveArrayStorageSink(value)
            return this.IsWidenedArrayElementStorage(sink, elementPosition)
        }

        private func IsGeneratedArrayElementPromotedSink(symbol ISymbol?) bool -> symbol != nil &&
            ObliviousNullabilityAnalyzer.IsGeneratedArrayElementAssignedNull(
            this.context.Compilation,
            symbol,
            this.context.RepositoryCompilations ?? this.context.SiblingCompilations
        )

        // Issue #3726: #3682's rule stated for a value that is KNOWN nil rather
        // than the literal `nil`. A theory parameter a data row supplies `null`
        // for (`[InlineData(null, …)]`) really does arrive nil on that row, and
        // the element type is still inferred AT the literal — so widening it is
        // the same faithful repair #3682 makes. Bridging with `!!` instead is
        // exactly the "clean C# turned into a runtime throw" that rule rejects:
        // `new[] { flag, … }.Where(a => a is not null)` deliberately tolerates
        // the null, and `flag!!` would throw before the filter ever ran.
        //
        // Deliberately scoped to that attribute-stated evidence rather than to
        // every promoted declaration: generalizing it to the whole taint
        // fixpoint rewrites ~50 files across the corpus (an array literal's
        // element type is load-bearing for what the literal converts to), which
        // is its own decision.
        private func IsNullDataRowRead(expression ExpressionSyntax?) bool {
            let symbol ISymbol? = this.context.GetSymbolInfo(expression).Symbol
            return symbol is IParameterSymbol && ObliviousNullabilityAnalyzer.HasNullDataRowArgument(symbol) &&
                this.ShouldPromoteToNullableReference(symbol)
        }

        // Issue #1072 (field/property initializer form): field/property
        // initializers first consume the shared symbol-position promotion
        // decision, then the distinct direct-initializer signal (`?.`, declared
        // `T?` metadata, etc.) that has no declaration symbol of its own.
        private func PromoteIfInitializerNullable(
            type GTypeReference?,
            symbol ISymbol?,
            initializer ExpressionSyntax
        ) GTypeReference? {
            if type == nil || type.IsNullable || symbol == nil {
                return type
            }
            let declaredType ITypeSymbol? = switch symbol {
                case field is IFieldSymbol: field.Type
                case property is IPropertySymbol: property.Type
                default: default(ITypeSymbol?)
            }
            if !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(declaredType) ||
                declaredType!!.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                return type
            }
            return if this.ShouldPromoteToNullableReference(symbol) || this.IsNullableInitializer(initializer) {
                MakeNullable(type)
            } else {
                type
            }
        }

        // Determines whether <paramref name="expression"/> (a field/property
        // initializer) yields a nullable reference value. Because the migrated
        // corpus typically compiles with the nullable context DISABLED, flow
        // nullability is unavailable, so this combines (a) syntactic forms that
        // introduce null (`a?.b`, `a ?? nullableFallback`, `cond ? a : b`) with
        // (b) the bound symbol's DECLARED nullable annotation, which survives in
        // BCL/source metadata regardless of the consuming nullable context
        // (e.g. `AssemblyName.Name` and `Path.GetFileNameWithoutExtension(...)`
        // are declared `string?`). `x!` suppresses nullability.
        private func IsNullableInitializer(expression ExpressionSyntax?) bool {
            if expression == nil || this.IsCallableValueExpression(expression) {
                return false
            }
            switch expression {
                case paren is ParenthesizedExpressionSyntax {
                    return this.IsNullableInitializer(paren.Expression)
                }
                case suppress is PostfixUnaryExpressionSyntax when suppress.IsKind(
                    SyntaxKind.SuppressNullableWarningExpression
                ) {
                    return false
                }
                case ConditionalAccessExpressionSyntax {
                    return true
                }
                case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                    return this.IsNullableInitializer(coalesce.Right)
                }
                case coalesceAssignment is AssignmentExpressionSyntax when coalesceAssignment.IsKind(
                    SyntaxKind.CoalesceAssignmentExpression
                ) {
                    return !this.CoalesceAssignmentResultIsStaticallyNonNull(coalesceAssignment) &&
                        this.IsNullableInitializer(coalesceAssignment.Right)
                }
                case ternary is ConditionalExpressionSyntax {
                    return this.IsNullableInitializer(ternary.WhenTrue) || this.IsNullableInitializer(ternary.WhenFalse)
                }
            }
            // Issue #5527: an await (or synchronous GetAwaiter().GetResult()) of a `Task<T?>` where C# runs no flow analysis.
            if expression is Microsoft.CodeAnalysis.CSharp.Syntax.AwaitExpressionSyntax awaited &&
                this.DeclaredAwaitedResultIsAnnotatedNullable(awaited) {
                return true
            }
            if ObliviousNullabilityAnalyzer.TryGetSynchronousAwaiterTarget(
                expression,
                this.context.SemanticModel,
                out var awaitedTask
            ) &&
                this.DeclaredAwaitedTaskIsAnnotatedNullable(awaitedTask!!, expression) {
                return true
            }
            // Flow nullability when the nullable context happens to be enabled.
            let info = this.context.GetTypeInfo(expression)
            if info.Nullability.Annotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                return true
            }
            // Issue #3802: a `[return: NotNullIfNotNull(nameof(p))]` return is
            // declared `T?` but is exactly as nullable as its named argument,
            // so answer for the ARGUMENT rather than reading the declared `T?`
            // below. The argument's own EMITTED type is what gsc will see, so
            // the taint fixpoint's promotion decision counts here as much as
            // the syntactic one — reading only the latter is what left
            // `Path.GetFileNameWithoutExtension(downloadFileName)` unpromoted
            // in Oahu while `downloadFileName` itself was promoted to `string?`.
            if ConditionalNotNullPostcondition.TryGetForwardedArgument(
                expression,
                func (node ExpressionSyntax) ISymbol? {
                    return this.context.GetSymbolInfo(node).Symbol
                },
                out var conditionalSource
            ) {
                return this.IsNullableInitializer(conditionalSource) || this.ShouldPromoteToNullableReference(
                    this.context.GetSymbolInfo(conditionalSource).Symbol
                )
            }
            // Otherwise consult the bound symbol's declared annotation.
            let symbol ISymbol? = this.context.GetSymbolInfo(expression).Symbol
            let symbolType ITypeSymbol? = switch symbol {
                case m is IMethodSymbol: m.ReturnType
                case p is IPropertySymbol: p.Type
                case f is IFieldSymbol: f.Type
                case l is ILocalSymbol: l.Type
                case pr is IParameterSymbol: pr.Type
                default: default(ITypeSymbol?)
            }
            return symbolType != nil &&
                symbolType.IsReferenceType == true &&
                symbolType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated
        }

        // Issue #3644: the subset of <see cref="IsNullableInitializer"/> whose
        // nullability is written into the EXPRESSION SHAPE itself (`a?.b`,
        // `a ?? nullableFallback`, `cond ? a : b` with a nullable arm) rather
        // than inherited from a bound member's declared `T?` annotation. The
        // runtime-lambda result seam keeps these shapes unasserted (their
        // nullability is deliberate) while a flat declared-annotated member
        // read forwarded as the lambda result is bridged with `!!` to preserve
        // the oblivious C# delegate's non-null return contract.
        private func IsSyntacticallyNullableResultShape(expression ExpressionSyntax?) bool {
            switch expression {
                case paren is ParenthesizedExpressionSyntax {
                    return this.IsSyntacticallyNullableResultShape(paren.Expression)
                }
                case ConditionalAccessExpressionSyntax {
                    return true
                }
                case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                    return this.IsNullableInitializer(coalesce.Right)
                }
                case coalesceAssignment is AssignmentExpressionSyntax when coalesceAssignment.IsKind(
                    SyntaxKind.CoalesceAssignmentExpression
                ) {
                    return !this.CoalesceAssignmentResultIsStaticallyNonNull(coalesceAssignment) &&
                        this.IsNullableInitializer(coalesceAssignment.Right)
                }
                case ternary is ConditionalExpressionSyntax {
                    return this.IsNullableInitializer(ternary.WhenTrue) || this.IsNullableInitializer(ternary.WhenFalse)
                }
                default {
                    return false
                }
            }
        }

        // Issue #1072/#2113/#914: the single translator-side promotion decision
        // for a reference-typed symbol position. Declaration rendering and sink
        // `!!` insertion both route through this helper so a tainted interface/
        // implementation member, local/parameter/property/field, or method return
        // gets the same `T?`/forgiveness treatment everywhere.
        /// Decides whether [`symbol`](paramref) is a declaration that the translator emits as `T?`
        /// although C# declares it non-null: a parameter or `out` parameter that cs2gs widened, or a local
        /// that an `out var x` / `out T x` argument declares for such a parameter, or a local that a
        /// deconstruction declares for such a `Deconstruct` element (G# infers the local's type from the
        /// widened declaration).
        /// @remarks This is the one place that names the declarations whose reads need a forgiving
        /// `!!` when the C# flow state at the read is non-null (issue #5254). The flow-state rule
        /// itself stays in `ReceiverNeedsNullForgiveness`.
        private func IsTranslatorWidenedDeclaration(symbol ISymbol?) bool {
            // The declaration side never widens a variadic carrier (`TranslateParameter`).
            if IsVariadicCarrierParameter(symbol) {
                return false
            }
            // Nor a lambda parameter whose annotation would drive type inference (`MapLambdaParameter`).
            if symbol is IParameterSymbol lambdaParameter &&
                lambdaParameter.ContainingSymbol is IMethodSymbol{MethodKind: MethodKind.AnonymousFunction} &&
                lambdaParameter
                .DeclaringSyntaxReferences
                .FirstOrDefault()
                ?.GetSyntax() is ParameterSyntax lambdaParameterSyntax &&
                this.LambdaParameterAnnotationFeedsTypeInference(lambdaParameterSyntax) {
                return false
            }
            if this.ShouldPromoteToNullableReference(symbol) {
                return true
            }
            if symbol is not ILocalSymbol local {
                return false
            }
            for reference in local.DeclaringSyntaxReferences {
                // `out var x` declares through a designation; `out T x` through a declaration expression.
                let declaration SyntaxNode? = reference.GetSyntax()?.Parent
                let argumentNode SyntaxNode? = if declaration is DeclarationExpressionSyntax {
                    declaration.Parent
                } else {
                    default(SyntaxNode?)
                }
                if argumentNode is ArgumentSyntax argument && argument.RefKindKeyword.IsKind(SyntaxKind.OutKeyword) &&
                    this.context.SemanticModel.GetOperation(argument) is IArgumentOperation{Parameter: {} parameter} &&
                    this.ShouldPromoteToNullableReference(parameter.OriginalDefinition) {
                    return true
                }
            }
            // A deconstructed local (`var (a, b) = e`, `(T a, U b) = e`, `foreach
            // (var (a, b) in items)`) is emitted without a type, so G# infers it
            // from the `Deconstruct` element it receives.
            let element = this.DeconstructedElementDeclaration(local)
            return element != nil && this.IsTranslatorWidenedDeclaration(element)
        }

        // Issue #5508: the declaration whose value a deconstructed local receives
        // (see `ObliviousNullabilityAnalyzer.DeconstructedElementDeclaration`,
        // which also gives the oblivious taint its deconstruction edges, #5561).
        private func DeconstructedElementDeclaration(local ILocalSymbol) ISymbol? {
            return if local
                .DeclaringSyntaxReferences
                .FirstOrDefault()
                ?.GetSyntax() is SingleVariableDesignationSyntax designation {
                ObliviousNullabilityAnalyzer.DeconstructedElementDeclaration(
                    designation,
                    this.context.SemanticModel,
                    this.context.RepositoryCompilations ?? this.context.SiblingCompilations
                )
            } else {
                default(ISymbol?)
            }
        }

        // Inferred, unchanged locals inherit the emitted positional declaration, not Roslyn's local annotation.
        private func InferredDeconstructedPositionalParameter(local ILocalSymbol) IParameterSymbol? {
            if !IsImplicitlyTypedLocal(local) ||
                this.state.EmittedLocalTypeClauses.Contains(local) ||
                local
                .DeclaringSyntaxReferences
                .FirstOrDefault()
                ?.GetSyntax() is not SingleVariableDesignationSyntax designation ||
                this.IsSymbolReassigned(local, this.GetNullabilityScope(local) ?? designation.SyntaxTree.GetRoot()) ||
                !this.TryGetDeconstructionSlotInfo(designation, out var conversion, out var sourceType) ||
                !conversion.IsIdentity ||
                this.DeconstructedElementDeclaration(local) is not IPropertySymbol property ||
                NormalizePositionalRecordProperty(property) is not IParameterSymbol parameter ||
                !SymbolEqualityComparer.Default.Equals(parameter.Type, sourceType) ||
                !this.EmittedAssemblyIdentities()!!.Contains(parameter.ContainingAssembly.Identity) ||
                !parameter.DeclaringSyntaxReferences.Any(
                (reference SyntaxReference) -> this.IsTranslatedByThisRun(reference.SyntaxTree)
            ) {
                return nil
            }
            return parameter
        }

        /// Issue #5254: whether G# infers the type of the sink from [`value`](paramref). That holds
        /// for a method type parameter that has no constraint a nullable type argument would break.
        /// A constrained parameter keeps its non-null type argument, so its argument needs the `!!`.
        private func SinkInfersTypeFromValue(
            sink ISymbol?,
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?
        ) bool {
            if sink is not IParameterSymbol parameter || !this.IsInferredGenericParameterTarget(parameter, value) {
                return false
            }
            let declared = parameter.OriginalDefinition.Type
            let inferred ITypeSymbol? = if this.IsExpandedParamsArgument(value, parameter) {
                GetParamsElementType(parameter.OriginalDefinition) ?? declared
            } else {
                declared
            }
            return inferred is ITypeParameterSymbol typeParameter &&
                !NullableTypeArgumentViolatesTranslatedConstraints(typeParameter) &&
                !this.OtherArgumentFixesTypeParameterToNonNull(value, parameter, typeParameter)
        }

        private func EmittedExpandedParamsElementMayBeNull(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?
        ) bool {
            var current = expression
            while (
                current is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax or
                    Microsoft.CodeAnalysis.CSharp.Syntax.CheckedExpressionSyntax
            ) {
                current = switch current {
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
                    default: current
                }
            }
            if current == nil || IsNullOrSuppressedNull(current) || current.IsKind(
                Microsoft.CodeAnalysis.CSharp.SyntaxKind.DefaultLiteralExpression
            ) ||
                current is DefaultExpressionSyntax {
                return true
            }
            if current is CastExpressionSyntax castExpression && this.IsNullPreservingReferenceCast(castExpression) {
                return this.EmittedExpandedParamsElementMayBeNull(castExpression.Expression)
            }
            if current is Microsoft.CodeAnalysis.CSharp.Syntax.ConditionalExpressionSyntax conditional {
                return this.EmittedExpandedParamsElementMayBeNull(conditional.WhenTrue) ||
                    this.EmittedExpandedParamsElementMayBeNull(conditional.WhenFalse)
            }
            if current is Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionSyntax switchExpression {
                return switchExpression.Arms.Any(
                    (arm Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionArmSyntax) ->
                    this.EmittedExpandedParamsElementMayBeNull(arm.Expression)
                )
            }
            if current is Microsoft.CodeAnalysis.CSharp.Syntax.BinaryExpressionSyntax coalesce && coalesce.IsKind(
                Microsoft.CodeAnalysis.CSharp.SyntaxKind.CoalesceExpression
            ) {
                return this.EmittedExpandedParamsElementMayBeNull(coalesce.Right)
            }
            if current is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax coalesceAssignment &&
                coalesceAssignment.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.CoalesceAssignmentExpression) {
                return !this.CoalesceAssignmentResultIsStaticallyNonNull(coalesceAssignment) &&
                    this.EmittedExpandedParamsElementMayBeNull(coalesceAssignment.Right)
            }
            if this.GetExpressionNullablePositions(current) is {} positions &&
                (positions.Nullable.Contains("") || positions.Platform.Contains("")) {
                return true
            }
            return this.NullableReferenceValueMayBeNull(
                current,
                respectDeclaredAnnotations: true,
                respectDeclaredCallResults: true
            )
        }

        private func OtherArgumentFixesTypeParameterToNonNull(
            callSite Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            parameter IParameterSymbol,
            typeParameter ITypeParameterSymbol
        ) bool {
            if parameter.ContainingSymbol is IMethodSymbol{Parameters: {Length: 1}, ReducedFrom: nil} ||
                parameter.ContainingSymbol is IPropertySymbol{Parameters: {Length: 1}} {
                return false
            }
            let enclosingArgument ArgumentSyntax? = if callSite == nil {
                default(ArgumentSyntax?)
            } else {
                this.FindEnclosingArgumentThroughReferenceCasts(callSite)
            }
            if enclosingArgument?.Parent is not BaseArgumentListSyntax argumentList || argumentList.Parent == nil {
                return false
            }
            let callNode = argumentList.Parent!!
            let cacheKey = (callNode, parameter.Name, typeParameter.Ordinal)
            if this.nonParamsTypeParameterBounds.TryGetValue(cacheKey, out var cached) {
                return cached
            }
            let computed = this.ComputeOtherArgumentFixesTypeParameterToNonNull(
                callNode,
                argumentList,
                enclosingArgument,
                parameter,
                typeParameter
            )
            this.nonParamsTypeParameterBounds[cacheKey] = computed
            return computed
        }

        private func ComputeOtherArgumentFixesTypeParameterToNonNull(
            callNode SyntaxNode,
            argumentList BaseArgumentListSyntax,
            enclosingArgument ArgumentSyntax?,
            parameter IParameterSymbol,
            typeParameter ITypeParameterSymbol
        ) bool {
            let receiverExpression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax? = switch callNode {
                case InvocationExpressionSyntax{
                    Expression: MemberAccessExpressionSyntax memberAccess
                }: memberAccess.Expression
                case InvocationExpressionSyntax{Expression: MemberBindingExpressionSyntax} bindingCall: bindingCall
                    .Ancestors()
                    .OfType[ConditionalAccessExpressionSyntax]()
                    .FirstOrDefault()
                    ?.Expression
                default: default(Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?)
            }
            if receiverExpression != nil &&
                this.context.GetSymbolInfo(callNode).Symbol is IMethodSymbol{ReducedFrom: {} reducedFrom} &&
                reducedFrom.OriginalDefinition.Parameters.FirstOrDefault() is {} receiverParameter {
                let receiverType ITypeSymbol? = this.GetExpressionInferenceType(receiverExpression)
                let initialVariance = if receiverParameter.RefKind != RefKind.None {
                    VarianceKind.None
                } else {
                    VarianceKind.Out
                }
                if receiverType != nil &&
                    ParameterArgumentPreventsNullableInference(
                    receiverParameter.Type,
                    receiverType,
                    this.GetExpressionNullablePositions(receiverExpression),
                    typeParameter,
                    initialVariance
                ) {
                    return true
                }
            }
            for var i = 0; i < argumentList.Arguments.Count; i++ {
                let otherArgument = argumentList.Arguments[i]
                if otherArgument == enclosingArgument || (otherArgument.NameColon == nil && i >= parameter.Ordinal) {
                    continue
                }
                let otherParameter IParameterSymbol? = this.GetArgumentParameter(otherArgument)
                if otherParameter == nil || otherParameter.Name == parameter.Name {
                    continue
                }
                let argumentType ITypeSymbol? = this.GetExpressionInferenceType(
                    otherArgument.Expression,
                    otherArgument,
                    otherParameter
                )
                if argumentType == nil {
                    continue
                }
                let isEmittedIn = otherArgument.RefKindKeyword.IsKind(
                    Microsoft.CodeAnalysis.CSharp.SyntaxKind.InKeyword
                ) ||
                    (
                    this.TargetsSourceDeclaredInParameter(otherArgument) && this.PassesInArgumentWithoutConversion(
                        otherArgument
                    )
                )
                let initialVariance = if (otherParameter.RefKind is RefKind.Ref or RefKind.Out) || isEmittedIn {
                    VarianceKind.None
                } else {
                    VarianceKind.Out
                }
                if ParameterArgumentPreventsNullableInference(
                    otherParameter.OriginalDefinition.Type,
                    argumentType,
                    this.GetExpressionNullablePositions(otherArgument.Expression),
                    typeParameter,
                    initialVariance
                ) {
                    return true
                }
            }
            return false
        }

        private func GetExpressionNullablePositions(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?
        ) ObliviousPositionSet? {
            let dropsTopLevelSuppression = expression?.Parent is ArgumentSyntax parentArgument &&
                this.PassesArgumentStorageUnasserted(parentArgument)
            var unwrapped = expression
            var suppressedTopLevel = false
            while (
                unwrapped is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax or
                    Microsoft.CodeAnalysis.CSharp.Syntax.CheckedExpressionSyntax or
                    PostfixUnaryExpressionSyntax and
                    {RawKind: int32(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SuppressNullableWarningExpression)}
            ) {
                if unwrapped is PostfixUnaryExpressionSyntax && !dropsTopLevelSuppression {
                    suppressedTopLevel = true
                }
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
                    case postfix is PostfixUnaryExpressionSyntax: postfix.Operand
                    default: unwrapped
                }
            }
            if unwrapped == nil {
                return nil
            }
            let symbol ISymbol? = this.context.GetSymbolInfo(unwrapped).Symbol
            if symbol is IMethodSymbol callableMethod &&
                (
                unwrapped is AnonymousFunctionExpressionSyntax ||
                    (
                    callableMethod.MethodKind != MethodKind.Constructor &&
                        !(unwrapped is InvocationExpressionSyntax) &&
                        !(unwrapped is BaseObjectCreationExpressionSyntax)
                )
            ) {
                return this.ProjectCallableNullablePositions(unwrapped, callableMethod)
            }
            var result ObliviousPositionSet? = nil
            if this.ConvertedObliviousPositionsOf(
                unwrapped,
                this.context.SemanticModel,
                this.ObliviousContainerFlowState()
            ) is {} valuePositions {
                result = ObliviousPositionSet()
                result.UnionWith(valuePositions)
            }
            if this.UserDefinedConversionOperator(unwrapped, this.context.SemanticModel) is {} conversionOperator {
                if !suppressedTopLevel &&
                    (
                    this.ShouldPromoteToNullableReference(conversionOperator) || this.IsTranslatorWidenedDeclaration(
                        conversionOperator
                    )
                ) {
                    result ??= ObliviousPositionSet()
                    result.Nullable.Add("")
                }
                if suppressedTopLevel && result != nil {
                    result.Nullable.Remove("")
                    result.Platform.Remove("")
                }
                return result
            }
            if !suppressedTopLevel &&
                symbol != nil &&
                (
                this.ShouldPromoteToNullableReference(symbol) || this.IsTranslatorWidenedDeclaration(symbol) ||
                    this.GetDeclaredValueType(unwrapped)
                    ?.NullableAnnotation == Microsoft
                    .CodeAnalysis
                    .NullableAnnotation
                    .Annotated
            ) {
                result ??= ObliviousPositionSet()
                result.Nullable.Add("")
            }
            if symbol != nil && !(symbol is ILocalSymbol) {
                let declared = this.ObliviousContainerPositions(symbol)
                if declared != nil && declared.Count > 0 {
                    result ??= ObliviousPositionSet()
                    result.Nullable.UnionWith(declared)
                }
            }
            if suppressedTopLevel && result != nil {
                result.Nullable.Remove("")
                result.Platform.Remove("")
            }
            return result
        }

        private func ProjectCallableNullablePositions(
            unwrapped Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            callableMethod IMethodSymbol
        ) ObliviousPositionSet? {
            if this
                .context
                .GetTypeInfo(unwrapped)
                .ConvertedType is not INamedTypeSymbol{TypeKind: TypeKind.Delegate} named ||
                named.OriginalDefinition.DelegateInvokeMethod is not{} invokeDefinition {
                return nil
            }
            let definition = named.OriginalDefinition
            if definition.TypeParameters.Length == 0 ||
                callableMethod.Parameters.Length != invokeDefinition.Parameters.Length {
                return nil
            }
            let bindings = TypeParameterMap()
            let boundParameters = HashSet[ITypeParameterSymbol](SymbolEqualityComparer.Default)
            for var i = 0; i < invokeDefinition.Parameters.Length; i++ {
                let parameterSymbol = callableMethod.Parameters[i]
                let parameterPositions = this.GetCallableSymbolNullablePositions(parameterSymbol)
                let parameterVariance = if invokeDefinition.Parameters[i].RefKind != RefKind.None {
                    VarianceKind.None
                } else {
                    VarianceKind.In
                }
                MergeCallableSlotPositions(
                    invokeDefinition.Parameters[i].Type,
                    parameterSymbol.Type,
                    parameterPositions,
                    parameterVariance,
                    bindings,
                    boundParameters
                )
            }
            let returnVariance = if invokeDefinition.ReturnsByRef || invokeDefinition.ReturnsByRefReadonly {
                VarianceKind.None
            } else {
                VarianceKind.Out
            }
            if !(unwrapped is AnonymousFunctionExpressionSyntax) && !invokeDefinition.ReturnsVoid {
                let returnPositions = this.GetCallableSymbolNullablePositions(callableMethod)
                MergeCallableSlotPositions(
                    invokeDefinition.ReturnType,
                    callableMethod.ReturnType,
                    returnPositions,
                    returnVariance,
                    bindings,
                    boundParameters
                )
            } else if unwrapped is AnonymousFunctionExpressionSyntax anonymousFunction &&
                !invokeDefinition.ReturnsVoid {
                var returnPositions ObliviousPositionSet? = nil
                for returnExpression in GetLambdaResultExpressions(anonymousFunction) {
                    if this.GetExpressionNullablePositions(returnExpression) is {} expressionPositions {
                        returnPositions ??= ObliviousPositionSet()
                        returnPositions.UnionWith(expressionPositions)
                    }
                }
                if anonymousFunction.AsyncKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.AsyncKeyword) &&
                    returnPositions != nil {
                    returnPositions = Prefixed(returnPositions, "0")
                }
                MergeCallableSlotPositions(
                    invokeDefinition.ReturnType,
                    callableMethod.ReturnType,
                    returnPositions,
                    returnVariance,
                    bindings,
                    boundParameters
                )
            }
            if bindings.Count == 0 {
                return nil
            }
            let result = ObliviousPositionSet()
            Substitute(definition, bindings, "", result)
            return if result.IsEmpty {
                nil
            } else {
                result
            }
        }

        private func GetCallableSymbolNullablePositions(symbol ISymbol) ObliviousPositionSet? {
            var result ObliviousPositionSet? = nil
            let promotedTopLevel = if symbol is IParameterSymbol{
                ContainingSymbol: IMethodSymbol{MethodKind: MethodKind.AnonymousFunction}
            } {
                this.IsTranslatorWidenedDeclaration(symbol)
            } else {
                this.ShouldPromoteToNullableReference(symbol) || this.IsTranslatorWidenedDeclaration(symbol)
            }
            if promotedTopLevel {
                result ??= ObliviousPositionSet()
                result.Nullable.Add("")
            }
            let declared = this.ObliviousContainerPositions(symbol)
            if declared != nil && declared.Count > 0 {
                result ??= ObliviousPositionSet()
                result.Nullable.UnionWith(declared)
            }
            if this.IsFrozenObliviousImportMember(symbol) {
                result ??= ObliviousPositionSet()
                CollectPlatformPositions(StorageType(UnreducedDefinition(symbol)), "", result.Platform)
            }
            return result
        }

        private func GetExpressionInferenceType(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            argument ArgumentSyntax? = nil,
            parameter IParameterSymbol? = nil
        ) ITypeSymbol? {
            var current = expression
            while (
                current is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax or
                    Microsoft.CodeAnalysis.CSharp.Syntax.CheckedExpressionSyntax or
                    PostfixUnaryExpressionSyntax and
                    {RawKind: int32(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SuppressNullableWarningExpression)}
            ) {
                current = switch current {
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
                    case postfix is PostfixUnaryExpressionSyntax: postfix.Operand
                    default: current
                }
            }
            if current == nil {
                return nil
            }
            if IsNullOrSuppressedNull(current) {
                return if argument != nil && this.LowersNullArgumentToTypedDefault(argument, parameter) {
                    (this.context.GetTypeInfo(current).ConvertedType ?? parameter?.Type)?.WithNullableAnnotation(
                        Microsoft.CodeAnalysis.NullableAnnotation.NotAnnotated
                    )
                } else {
                    default(ITypeSymbol?)
                }
            }
            if this.UserDefinedConversionOperator(current, this.context.SemanticModel) is {} conversionOperator {
                return if this.ShouldPromoteToNullableReference(conversionOperator) ||
                    this.IsTranslatorWidenedDeclaration(conversionOperator) {
                    conversionOperator.ReturnType.WithNullableAnnotation(
                        Microsoft.CodeAnalysis.NullableAnnotation.Annotated
                    )
                } else {
                    conversionOperator.ReturnType
                }
            }
            let typeInfo = this.context.GetTypeInfo(current)
            if typeInfo.Type != nil {
                return typeInfo.Type
            }
            if current.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.DefaultLiteralExpression) {
                return typeInfo.ConvertedType
            }
            let hasCallableParameters = !(
                current is AnonymousMethodExpressionSyntax anonymousMethod && anonymousMethod.ParameterList == nil
            )
            if hasCallableParameters && this.context.GetSymbolInfo(current).Symbol is IMethodSymbol callableMethod {
                return this.ConstructDelegateFromCallableMethod(
                    typeInfo.ConvertedType,
                    callableMethod,
                    includeReturn: !(current is AnonymousFunctionExpressionSyntax)
                )
            }
            return nil
        }

        private func LowersNullArgumentToTypedDefault(argument ArgumentSyntax, targetParameter IParameterSymbol?) bool {
            let targetType ITypeSymbol? = targetParameter?.Type
            if targetParameter == nil ||
                targetType == nil ||
                !IsNullOrSuppressedNull(argument.Expression) ||
                !targetType.IsReferenceType ||
                targetParameter.OriginalDefinition.Type is ITypeParameterSymbol {
                return false
            }
            if targetParameter.ContainingAssembly?.Name != "Gsharp.Runtime.Values" &&
                !ContainsTypeParameter(targetParameter.OriginalDefinition.Type) {
                return false
            }
            let targetIsPromotedMigratedSibling = !SymbolEqualityComparer.Default.Equals(
                targetParameter.ContainingAssembly,
                this.context.Compilation.Assembly
            ) &&
                targetParameter.ContainingAssembly?.Name is {} targetAssemblyName &&
                targetAssemblyName != this.context.Compilation.AssemblyName &&
                (this.context.RepositoryCompilations ?? this.context.SiblingCompilations)?.Any(
                (compilation CSharpCompilation) -> compilation.AssemblyName == targetAssemblyName
            ) == true &&
                this.ShouldPromoteToNullableReference(targetParameter)
            return !targetIsPromotedMigratedSibling && !this.IsObliviousImportedInferredTypeParameterTarget(
                targetParameter,
                argument.Expression
            ) &&
                this.TargetWillRemainNonNullableReference(targetType, targetParameter, argument.Expression)
        }

        private func ConstructDelegateFromCallableMethod(
            convertedType ITypeSymbol?,
            callableMethod IMethodSymbol,
            includeReturn bool
        ) ITypeSymbol? {
            if convertedType is not INamedTypeSymbol named {
                return convertedType
            }
            if named.TypeKind == TypeKind.Delegate &&
                named.OriginalDefinition.DelegateInvokeMethod is {} invokeDefinition {
                let definition = named.OriginalDefinition
                if definition.TypeParameters.Length == 0 ||
                    callableMethod.Parameters.Length != invokeDefinition.Parameters.Length {
                    return named
                }
                let bindings = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
                for var i = 0; i < invokeDefinition.Parameters.Length; i++ {
                    let parameterSymbol = callableMethod.Parameters[i]
                    let isPromotedParameter = if callableMethod.MethodKind == MethodKind.AnonymousFunction {
                        this.IsTranslatorWidenedDeclaration(parameterSymbol)
                    } else {
                        this.ShouldPromoteToNullableReference(parameterSymbol) || this.IsTranslatorWidenedDeclaration(
                            parameterSymbol
                        )
                    }
                    let parameterType = if isPromotedParameter {
                        parameterSymbol.Type.WithNullableAnnotation(Microsoft.CodeAnalysis.NullableAnnotation.Annotated)
                    } else {
                        parameterSymbol.Type
                    }
                    let parameterVariance = if invokeDefinition.Parameters[i].RefKind != RefKind.None {
                        VarianceKind.None
                    } else {
                        VarianceKind.In
                    }
                    BindCallableTypeParameters(
                        invokeDefinition.Parameters[i].Type,
                        parameterType,
                        parameterVariance,
                        bindings,
                        this.context.Compilation
                    )
                }
                if includeReturn && !invokeDefinition.ReturnsVoid {
                    let returnType = if this.ShouldPromoteToNullableReference(callableMethod) ||
                        this.IsTranslatorWidenedDeclaration(callableMethod) {
                        callableMethod.ReturnType.WithNullableAnnotation(
                            Microsoft.CodeAnalysis.NullableAnnotation.Annotated
                        )
                    } else {
                        callableMethod.ReturnType
                    }
                    let returnVariance = if invokeDefinition.ReturnsByRef || invokeDefinition.ReturnsByRefReadonly {
                        VarianceKind.None
                    } else {
                        VarianceKind.Out
                    }
                    BindCallableTypeParameters(
                        invokeDefinition.ReturnType,
                        returnType,
                        returnVariance,
                        bindings,
                        this.context.Compilation
                    )
                }
                let typeArguments = List[ITypeSymbol](definition.TypeParameters.Length)
                for var i = 0; i < definition.TypeParameters.Length; i++ {
                    typeArguments.Add(
                        if bindings.TryGetValue(definition.TypeParameters[i], out var bound) {
                            bound
                        } else {
                            named.TypeArguments[i]
                        }
                    )
                }
                return definition.Construct(typeArguments.ToArray())
            }
            return named
        }

        private func ShouldPromoteToNullableReference(symbol ISymbol?, checkRefStorage bool = true) bool {
            let declared ITypeSymbol? = PromotableDeclaredType(symbol)
            if declared == nil || !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(declared) ||
                declared.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                return false
            }
            // Issue #5601: the answer is about the declaration the translator
            // emits, and it emits the original definition. A member of a
            // constructed type or method (`Box<Node>.Value`) is promoted only if
            // its original declaration can be: a slot typed by a type parameter
            // that is not constrained to a class (`T Value`) stays `T`, whatever
            // reference type the type argument substitutes, so a maybe-null
            // value stored into it keeps its bridge.
            if !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(
                PromotableDeclaredType(symbol?.OriginalDefinition)
            ) {
                return false
            }
            if checkRefStorage && this.TryGetRefStorageSlot(symbol, 0) is {} slot {
                return this.RefStorageIsNullable(slot, includeArrays: true)
            }
            if this.RefStorageContractIsFrozen(symbol, 0) || !this.ShouldPromoteToNullableReferenceCandidate(
                symbol,
                declared
            ) {
                return false
            }
            return !ObliviousNullabilityAnalyzer.IsTupleContractFixed(
                this.context.Compilation,
                symbol,
                string.Empty,
                this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            )
        }

        private func ShouldPromoteToNullableReferenceCandidate(symbol ISymbol?, declared ITypeSymbol) bool {
            // Issue #4356 follow-up: a field or property declared in ANOTHER
            // project of this migration is seen here through that project's
            // reference assembly (repository mode loads siblings as metadata),
            // so its declaration-side promotions — `[AllowNull]` below, the
            // #1072 usage scan — cannot be decided from this compilation. The
            // referenced project's own translation DID decide them and emitted
            // `T?`; ask the same questions of the declaring compilation so this
            // consumer's member chains get the `!!` gsc requires (GS0158).
            if this.DeclaringRepositoryMemberPromotes(symbol) {
                return true
            }
            if symbol is ILocalSymbol local && ObliviousNullabilityAnalyzer.ValueContractIsPromoted(
                this.context.Compilation,
                local
            ) {
                return true
            }
            if symbol is IMethodSymbol envelopeMethod && ObliviousNullabilityAnalyzer.IsReferenceReturnEnvelope(
                envelopeMethod
            ) {
                return ObliviousNullabilityAnalyzer.ReturnContractIsPromoted(this.context.Compilation, envelopeMethod)
            }
            // Issue #3694: C# gives a declaration two nullability contracts, an
            // INPUT and an OUTPUT one, and `[AllowNull]` keeps the output
            // non-nullable while widening the input — `[AllowNull] T P { get;
            // set; }` is exactly "the setter takes T?, the getter returns T",
            // the shape of a property whose setter normalises `null` to a
            // default. G# has a SINGLE nullability per declaration (ADR-0155,
            // Kotlin-style), so the only rendering that still accepts the
            // writes the C# accepts is `T?`; anything else turns a supported
            // assignment into an unrepresentable one (gsc GS0155 at the write —
            // and there is no `!!` for "assign nil to a non-nil target", so
            // there is nothing to bridge with at the use site).
            //
            // Being attribute-driven, this is decided by the DECLARATION alone:
            // no consumer evidence, no taint fixpoint, the same answer in every
            // compilation of a run. That is what makes it safe across projects,
            // where a consumer's promotion decision could otherwise disagree
            // with the contract the referenced project actually emitted.
            if ObliviousNullabilityAnalyzer.HasAllowNullWriteContract(symbol) {
                return true
            }
            if symbol is IMethodSymbol method && ObliviousNullabilityAnalyzer.ReturnContractIsPromoted(
                this.context.Compilation,
                method
            ) {
                return true
            }
            // Issue #3726: a data-driving attribute is a null-WRITING site. An
            // xunit theory declared `[InlineData(null, …)] void T(string a, …)`
            // genuinely receives `null` for `a` at runtime, and cs2gs emits the
            // attribute — `@InlineData(nil, …)` — right beside the parameter
            // list it renders, so a non-nullable `a` contradicts the file's own
            // attribute (gsc GS0274). Attribute-driven and therefore decided by
            // the DECLARATION alone, exactly like `[AllowNull]` above.
            if ObliviousNullabilityAnalyzer.HasNullDataRowArgument(symbol) {
                return true
            }
            // Issue #5508: a call that passes the author's own `null` / `null!`
            // into a parameter the C# declares non-nullable — and the slots that
            // parameter's value reaches unchanged — is decided by that evidence,
            // not by the annotation `!` was written to silence. Direct evidence
            // and pure forwarding only, decided by the DECLARATION across every
            // compilation of the run (see `IsNullArgumentTarget`).
            if ObliviousNullabilityAnalyzer.IsNullArgumentTarget(
                this.context.Compilation,
                NormalizePositionalRecordProperty(symbol),
                this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            ) {
                return true
            }
            if ObliviousNullabilityAnalyzer.IsImplementedInterfacePromotedMemberOrParameter(
                this.context.Compilation,
                symbol,
                this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            ) {
                return true
            }
            // EF Core treats reference properties from nullable-oblivious C#
            // entity types as optional. Preserve that model when translating
            // DbSet<T> entities; emitting a non-nullable G# property would make
            // EF materialize nullable database columns with GetString instead
            // of honoring DBNull.
            if this.IsObliviousCompilation() && symbol is IPropertySymbol property && this.efEntityTypes.Contains(
                property.ContainingType.OriginalDefinition
            ) {
                return true
            }
            // A function-type (delegate) parameter with an explicit `= null`
            // default is nullable by construction: a non-nullable function type
            // cannot carry a `nil` default at all (gsc GS0265 at the declaration
            // itself), so it must render `((…) -> R)?`. This is scoped to delegate
            // types because promoting arbitrary reference parameters cascades
            // nullable-mismatch errors (GS0156) at pass-through call sites that
            // would each need their own flow-driven promotion.
            if symbol is IParameterSymbol parameter &&
                EffectiveDefaultParameter(parameter) is {HasExplicitDefaultValue: true} defaulted &&
                defaulted.ExplicitDefaultValue == nil &&
                defaulted.Type.TypeKind == TypeKind.Delegate {
                return true
            }
            // Issue #2113: in a nullable-OBLIVIOUS compilation, a reference
            // declaration is rendered `T?` iff the whole-program transitive
            // null-taint analysis proved this symbol null-tainted. This is the
            // ONLY behavioral change for oblivious code. Issue #4262 widened
            // `IsTainted`'s entry gate to also answer for a nullable-ENABLED
            // asking compilation when a SIBLING is oblivious, but the
            // `declared.NullableAnnotation == NullableAnnotation.None` guard
            // immediately below still keeps every enabled-compilation path
            // byte-identical: an enabled declaration's own annotation is
            // `NotAnnotated`/`Annotated`, never `None`, so this branch is
            // unreachable for it regardless of what `IsTainted` would answer.
            //
            // Issue #914 (oblivious deferred-return-promotion): a REFERENCE-
            // constrained type parameter (`where T : class`) is eligible too. The
            // top-of-method guard already required `declared.IsReferenceType`, so
            // an UNCONSTRAINED `T` (whose `IsReferenceType` is false, and for whom
            // `T?` would mean `Nullable<T>`) never reaches here. For a class-
            // constrained `T`, `T?` is an unambiguous nullable reference — the
            // generated `var settings T? = …` locals already rely on it — and
            // `Cast[T]`/`typeof(T)`/`T()` NAME positions are unaffected because
            // they reference `T`, not the promoted symbol.
            //
            // Issue #2412: the taint fixpoint only walks ONE compilation's own
            // syntax trees, so a symbol whose ONLY tainting evidence lives in a
            // REFERENCED sibling project (loaded as its own separate
            // `CSharpCompilation` by `CSharpProjectLoader.
            // LoadProjectWithReferencesAsync`) — whether the symbol is declared
            // there directly, or is declared here/in a third project but only
            // gets wired into taint via a sibling's own interface-implementation
            // edges (issue #2285) — must also be checked against every sibling's
            // OWN cached result, not just `this.context.Compilation`'s (the
            // downstream consumer's translation unit, whose syntax never
            // contains that evidence). `this.context.SiblingCompilations` is
            // `null` for every existing single-compilation caller, so this
            // overload reduces to the exact prior single-compilation check —
            // a pure additive fix for the cross-project case.
            // Issue #3501: a symbol declared in a SHARED document (a source
            // file linked into several repo projects, e.g. test/Shared/*) must
            // translate identically in every project — the repository mirror
            // rejects divergent outputs. Its taint check therefore runs over
            // the whole repository's compilations, and the per-project
            // usage-driven fallback below is skipped for it.
            let sharedDocument = this.IsDeclaredInRepositorySharedDocument(symbol)
            let taintCompilations IReadOnlyList[CSharpCompilation]? = if IsStoredMemberNullabilitySymbol(symbol) ||
                sharedDocument {
                this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            } else {
                this.context.SiblingCompilations
            }
            // Issue #3501: a positional record's synthesized property and its
            // primary-constructor parameter are ONE declaration site (the same
            // ParameterSyntax) but TWO Roslyn symbols. The taint fixpoint keys
            // argument edges on the parameter (`new Entry(null, …)`), while a
            // member read (`entry.GsNamespace`) binds the property — query the
            // parameter's taint for such a property so the value bridge and the
            // promoted declaration agree.
            if PartialCounterpart(symbol) is {} counterpart && PromotableDeclaredType(
                counterpart
            )?.NullableAnnotation == Microsoft
                .CodeAnalysis
                .NullableAnnotation
                .Annotated {
                return true
            }
            if declared.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.None &&
                PartialPartnerAllowsObliviousPromotion(symbol) &&
                ObliviousNullabilityAnalyzer.IsTainted(
                this.context.Compilation,
                NormalizePositionalRecordProperty(symbol),
                taintCompilations
            ) {
                return true
            }
            if symbol is IMethodSymbol returningMethod &&
                !returningMethod.ReturnsByRef &&
                !returningMethod.ReturnsByRefReadonly &&
                declared.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.None &&
                PartialPartnerAllowsObliviousPromotion(symbol) &&
                this.ObliviousMethodReturnsNullableRefStorage(returningMethod) {
                return true
            }
            // Issue #3676: a declaration inside an `<auto-generated/>` file is
            // nullable when the code directly writes `null` into it. The C#
            // compiler reports NO nullable diagnostics in generated code, so
            // such a declaration's `NotAnnotated` reference type was never
            // checked against the code that assigns or returns it — LSP
            // protocol plumbing marked generated (for StyleCop, not because it
            // is machine-written) freely writes `Filter = null` into a
            // `string Filter` and `return null` from a `string` method.
            // Translating those annotations at face value emits G# the C#
            // compiler never had to justify, and gsc — which has no such
            // suppression — rejects the `nil` (GS0155).
            if ObliviousNullabilityAnalyzer.IsGeneratedDeclarationAssignedNull(
                this.context.Compilation,
                symbol,
                this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            ) {
                return true
            }
            // Issue #3848: the promotion above stops at the generated
            // declaration itself, and a hand-authored method that does nothing
            // but hand that declaration's value back — `GetDocumentUri`, whose
            // every `return` is `DocumentUri.From(fallback)` /
            // `DocumentUri.FromFileSystemPath(…)`, both generated and both
            // promoted — loses it again, so the forgiveness pass bridges the
            // gap with a `!!` that THROWS on the null the C# happily returned.
            // `IsPromotedByPureForwarding` carries the promotion along that
            // edge, and along the write of the forwarded value into a
            // GENERATED sink (`Location.Uri`) so the `!!` does not simply move
            // one frame up. Its doc comment states the edge exactly; the
            // clauses are narrow because everything they exclude — a local, a
            // conditional arm, a `??` — is a place the value could have been
            // changed, and a hand-authored non-generated sink keeps its
            // annotation and its `!!` because the C# compiler actually checked
            // that write.
            if ObliviousNullabilityAnalyzer.IsPromotedByPureForwarding(
                this.context.Compilation,
                symbol,
                this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            ) {
                return true
            }
            return !sharedDocument && !(symbol is IMethodSymbol) && this.IsUsedAsNullable(
                symbol,
                this.GetNullabilityScope(symbol)
            )
        }

        private func RefStorageDestination(reference RefExpressionSyntax, model SemanticModel) ISymbol? ->
        ObliviousNullabilityAnalyzer.RefStorageDestination(reference, model)?.OriginalDefinition

        private func GetRefStorageSlot(symbol ISymbol, depth int32) RefStorageSlot {
            let identity = RefStorageIdentity(symbol)
            let slots = this.refStorageSlots!!
            if !slots.TryGetValue(identity, out var positions) {
                positions = Dictionary[int32, RefStorageSlot]()
                slots.Add(identity, positions)
            }
            if !positions.TryGetValue(depth, out var slot) {
                slot = RefStorageSlot(identity, depth)
                positions.Add(depth, slot)
            }
            return slot
        }

        private func ConnectRefStorage(
            target RefStorageSlot,
            expression ExpressionSyntax,
            model SemanticModel,
            visited HashSet[SyntaxNode]? = nil
        ) {
            let storage = UnwrapParenthesesAndSuppressions(expression)!!
            if storage is RefExpressionSyntax nested {
                this.ConnectRefStorage(target, nested.Expression, model, visited)
                return
            }
            if storage is ConditionalExpressionSyntax conditional {
                this.ConnectRefStorage(target, conditional.WhenTrue, model, visited)
                this.ConnectRefStorage(target, conditional.WhenFalse, model, visited)
                return
            }
            let (_, depth) = ObliviousNullabilityAnalyzer.RefArrayStorage(storage, model, out var receiver)
            var source = if receiver is DeclarationExpressionSyntax{
                Designation: SingleVariableDesignationSyntax designation
            } {
                model.GetDeclaredSymbol(designation)
            } else {
                model.GetSymbolInfo(receiver).Symbol
            }
            if source is IMethodSymbol{AssociatedSymbol: IPropertySymbol property} {
                source = property
            }
            if source == nil ||
                source is IDiscardSymbol ||
                (source is IFieldSymbol field && field.ContainingType.IsTupleType) {
                return
            }
            let activeVisited = visited ?? HashSet[SyntaxNode]()
            if depth == 0 &&
                receiver is InvocationExpressionSyntax invocation &&
                source is IMethodSymbol method &&
                ObliviousNullabilityAnalyzer.IsRefStorageSymbol(method) && activeVisited.Add(invocation) {
                var forwarded = false
                for (forwardedArgument, forwardedPrefix) in ObliviousNullabilityAnalyzer
                    .GetRefInvocationForwardedArguments(invocation, method, model) {
                    if forwardedPrefix.Length == 0 {
                        forwarded = true
                        this.ConnectRefStorage(target, forwardedArgument, model, activeVisited)
                    }
                }
                if forwarded && ObliviousNullabilityAnalyzer.IsSubstitutableMethodPosition(
                    method,
                    string.Empty,
                    valuePosition: true
                ) &&
                    this.RefStoragePositionType(source, depth)
                    ?.NullableAnnotation != Microsoft
                    .CodeAnalysis
                    .NullableAnnotation
                    .Annotated {
                    return
                }
            }
            if receiver is InvocationExpressionSyntax{
                Expression: MemberAccessExpressionSyntax{Name: IdentifierNameSyntax} access
            } &&
                model.GetTypeInfo(access.Expression).Type is INamedTypeSymbol receiverType {
                source = this.RefStorageIdentity(source, receiverType)
            }
            if depth > 0 {
                source = this.GetArrayStorageOwner(
                    source,
                    HashSet[ISymbol](SymbolEqualityComparer.Default),
                    preserveSubstitution: true
                ) ??
                    source
            }
            this.JoinRefStorageSlots(target, this.GetRefStorageSlot(source, depth))
            this.context.AfterRefStorageConnection?.Invoke(target.Symbol, source)
            var type = this.RefStorageSlotType(target)
            var nestedDepth = 0
            while type is IArrayTypeSymbol array {
                nestedDepth++
                this.JoinRefStorageSlots(
                    this.GetRefStorageSlot(target.Symbol, target.Depth + nestedDepth),
                    this.GetRefStorageSlot(source, depth + nestedDepth)
                )
                type = array.ElementType
            }
        }

        private func JoinRefStorageSlots(first RefStorageSlot, second RefStorageSlot) {
            let left = first.Root()
            let right = second.Root()
            if object.ReferenceEquals(left, right) {
                return
            }
            let larger = if left.Members.Count >= right.Members.Count {
                left
            } else {
                right
            }
            let smaller = if object.ReferenceEquals(larger, left) {
                right
            } else {
                left
            }
            smaller.Parent = larger
            larger.Members.AddRange(smaller.Members)
            smaller.Members.Clear()
        }

        private func EnsureRefStorageSlots() {
            if this.refStorageSlots != nil {
                return
            }
            let catalog = RefStorageCaches.GetOrCreateValue(this.context.CatalogIdentity)
            lock catalog {
                if catalog.Building != nil {
                    this.BuildRefStorageSlots()
                    return
                }
                if catalog.Published.TryGetValue(this.context.Compilation, out var complete) && complete.Slots != nil {
                    this.refStorageSlots = complete.Slots
                    this.frozenRefStorageContracts = complete.FrozenContracts
                    this.linkedRefStoragePromotions = complete.LinkedPromotions
                    return
                }
                let building = Dictionary[CSharpCompilation, RefStorageCompilationCache](
                    ReferenceEqualityComparer.Instance
                )
                catalog.Building = building
                try {
                    this.BuildRefStorageSlots()
                    this.context.BeforeRefStoragePublication?.Invoke()
                    this.context.CancellationToken.ThrowIfCancellationRequested()
                    for entry in building {
                        catalog.Published.GetValue(entry.Key, (key CSharpCompilation) -> entry.Value)
                    }
                } catch (error Exception) {
                    this.refStorageSlots = nil
                    this.frozenRefStorageContracts = nil
                    this.linkedRefStoragePromotions = Dictionary[ISymbol, HashSet[int32]](
                        SymbolEqualityComparer.Default
                    )
                    throw error
                } finally {
                    catalog.Building = nil
                }
            }
        }

        private func BuildRefStorageSlots() {
            let compilation = this.context.Compilation
            let cache = this.RefStorageCacheFor(compilation)
            if cache.Slots != nil {
                this.refStorageSlots = cache.Slots
                this.frozenRefStorageContracts = cache.FrozenContracts
                this.linkedRefStoragePromotions = cache.LinkedPromotions
                this.ReconcileLinkedRefStorageContracts(cache)
                return
            }
            this.refStorageSlots = Dictionary[ISymbol, Dictionary[int32, RefStorageSlot]](
                SymbolEqualityComparer.IncludeNullability
            )
            // Constructed slots retain nullable arguments. Declaration constraints use the original symbol.
            this.frozenRefStorageContracts = Dictionary[ISymbol, HashSet[int32]](SymbolEqualityComparer.Default)
            this.linkedRefStoragePromotions = cache.LinkedPromotions
            for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
                let tree = root.SyntaxTree
                this.context.CancellationToken.ThrowIfCancellationRequested()
                using let modelScope = this.context.UseSemanticModelFor(tree, compilation)
                let model = this.context.SemanticModel
                for reference in TranslationContext.GetEffectiveNodes(root, compilation).OfType[RefExpressionSyntax]() {
                    if this.RefStorageDestination(reference, model) is {} destination {
                        this.ConnectRefStorage(this.GetRefStorageSlot(destination, 0), reference.Expression, model)
                    }
                }
                for argument in TranslationContext.GetEffectiveNodes(root, compilation).OfType[ArgumentSyntax]() {
                    if (argument.RefKindKeyword.IsKind(SyntaxKind.RefKeyword)) && model.GetOperation(
                        argument
                    ) is IArgumentOperation{Parameter: {RefKind: RefKind.Ref} parameter} {
                        let storageType = ObliviousNullabilityAnalyzer.SymbolDeclaredType(
                            model.GetSymbolInfo(argument.Expression).Symbol
                        ) ??
                            model.GetTypeInfo(argument.Expression).Type
                        if storageType?.IsReferenceType == true &&
                            storageType?.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated &&
                            parameter
                            .Type
                            .NullableAnnotation == Microsoft
                            .CodeAnalysis
                            .NullableAnnotation
                            .NotAnnotated {
                            continue
                        }
                        if ObliviousNullabilityAnalyzer.IsSubstitutableMethodPosition(
                            parameter,
                            string.Empty,
                            valuePosition: true
                        ) {
                            continue
                        }
                        this.ConnectRefStorage(this.GetRefStorageSlot(parameter, 0), argument.Expression, model)
                    }
                }
            }
            this.FreezeRefStorageContracts()
            cache.Slots = this.refStorageSlots
            cache.FrozenContracts = this.frozenRefStorageContracts
            this.ReconcileLinkedRefStorageContracts(cache)
        }

        private func ReconcileLinkedRefStorageContracts(cache RefStorageCompilationCache) {
            if this.context.RepositoryCompilations is not{Count: > 1} repository || object.ReferenceEquals(
                cache.ReconciledRepository,
                this.context.CatalogIdentity
            ) {
                return
            }
            this.EnsureRepositorySharedDocumentPaths()
            if this.repositorySharedDocumentPaths!!.Count == 0 ||
                !this
                .context
                .Compilation
                .SyntaxTrees
                .Any((candidate SyntaxTree) -> this.repositorySharedDocumentPaths!!.Contains(candidate.FilePath)) {
                cache.ReconciledRepository = this.context.CatalogIdentity
                return
            }
            cache.ReconciledRepository = this.context.CatalogIdentity
            let visitors = List[DeclarationVisitor](){this}
            for owner in repository {
                if owner == this.context.Compilation {
                    continue
                }
                let tree = owner.SyntaxTrees.FirstOrDefault(
                    (candidate SyntaxTree) -> this.repositorySharedDocumentPaths!!.Contains(candidate.FilePath)
                )
                if tree == nil {
                    continue
                }
                let ownerCache = this.RefStorageCacheFor(owner)
                ownerCache.ReconciledRepository = this.context.CatalogIdentity
                // Foreign visitors compute local constraints without repository recursion.
                let ownerContext = this.context.CreateRelatedContext(
                    owner,
                    TranslationContext.GetEffectiveSemanticModel(owner, tree),
                    tree.FilePath
                )
                let ownerVisitor = DeclarationVisitor(
                    ownerContext,
                    this.typeMapper,
                    subclassedBases: nil,
                    staticUsingTargets: nil,
                    entryPoint: nil,
                    keptTopLevelProgram: nil,
                    partialTypeParts: nil,
                    CSharpToGSharpTranslator.GetOrCollectOwnedExtensions(owner),
                    this.nameAllocator,
                    widenObliviousReferenceFields: this.widenObliviousReferenceFields
                )
                ownerVisitor.EnsureRefStorageSlots()
                visitors.Add(ownerVisitor)
            }
            var changed bool
            do {
                this.context.CancellationToken.ThrowIfCancellationRequested()
                changed = false
                for source in visitors {
                    let promotions = Dictionary[ISymbol, HashSet[int32]](SymbolEqualityComparer.Default)
                    for slots in source.refStorageSlots!!.Values {
                        for slot in slots.Values {
                            if source.RefStoragePositionType(slot.Symbol.OriginalDefinition, slot.Depth)
                                ?.IsReferenceType != true {
                                continue
                            }
                            let tree = slot.Symbol.DeclaringSyntaxReferences.FirstOrDefault()?.SyntaxTree
                            if tree == nil || !source.context.Compilation.ContainsSyntaxTree(tree) {
                                continue
                            }
                            using let modelScope = source.context.UseSemanticModelForSymbol(tree, slot.Symbol)
                            if modelScope == nil {
                                continue
                            }
                            if source.RefStorageIsNullable(slot, includeArrays: true) {
                                if !promotions.TryGetValue(slot.Symbol.OriginalDefinition, out var positions) {
                                    positions = HashSet[int32]()
                                    promotions.Add(slot.Symbol.OriginalDefinition, positions)
                                }
                                positions.Add(slot.Depth)
                            }
                        }
                    }
                    let decisions = source.frozenRefStorageContracts!!
                        .Select(
                        (contract KeyValuePair[ISymbol, HashSet[int32]]) -> (
                            Symbol: contract.Key,
                            Positions: contract.Value,
                            Frozen: true
                        )
                    )
                        .Concat(
                        promotions.Select(
                            (promotion KeyValuePair[ISymbol, HashSet[int32]]) -> (
                                Symbol: promotion.Key,
                                Positions: promotion.Value,
                                Frozen: false
                            )
                        )
                    )
                        .ToList()
                    for contract in decisions {
                        for reference in contract.Symbol.DeclaringSyntaxReferences {
                            if !this.repositorySharedDocumentPaths!!.Contains(reference.SyntaxTree.FilePath) {
                                continue
                            }
                            let declaration = reference.GetSyntax()
                            for target in visitors {
                                if target == source {
                                    continue
                                }
                                let tree = target
                                    .context
                                    .Compilation
                                    .SyntaxTrees
                                    .FirstOrDefault(
                                    (candidate SyntaxTree) -> string.Equals(
                                        candidate.FilePath,
                                        reference.SyntaxTree.FilePath,
                                        StringComparison.OrdinalIgnoreCase
                                    )
                                )
                                if tree == nil || tree.GetRoot().FullSpan.End < reference.Span.End {
                                    continue
                                }
                                let node = tree.GetRoot().FindNode(reference.Span)
                                if node.RawKind != declaration.RawKind || node.ToString() != declaration.ToString() {
                                    continue
                                }
                                let symbol = TranslationContext
                                    .GetEffectiveSemanticModel(target.context.Compilation, tree)
                                    .GetDeclaredSymbol(node)
                                    ?.OriginalDefinition
                                if symbol == nil {
                                    continue
                                }
                                let decisions = if contract.Frozen {
                                    target.frozenRefStorageContracts!!
                                } else {
                                    target.linkedRefStoragePromotions
                                }
                                if !decisions.TryGetValue(symbol, out var positions) {
                                    positions = HashSet[int32]()
                                    decisions.Add(symbol, positions)
                                }
                                for depth in contract.Positions {
                                    changed |= positions.Add(depth)
                                    if !contract.Frozen {
                                        target.GetRefStorageSlot(symbol, depth)
                                    }
                                }
                            }
                        }
                    }
                }
                for visitor in visitors {
                    visitor.FreezeRefStorageContracts()
                }
            } while changed
        }

        private func TryGetRefStorageSlot(symbol ISymbol?, depth int32) RefStorageSlot? {
            if symbol == nil {
                return nil
            }
            this.EnsureRefStorageSlots()
            return if this.refStorageSlots!!.TryGetValue(RefStorageIdentity(symbol), out var positions) &&
                positions.TryGetValue(depth, out var slot) {
                slot
            } else {
                default(RefStorageSlot?)
            }
        }

        private func RefStoragePositionType(symbol ISymbol, position int32) ITypeSymbol? {
            var type = ObliviousNullabilityAnalyzer.SymbolDeclaredType(symbol)
            for var depth = 0; depth < position; depth++ {
                type = (type as IArrayTypeSymbol)?.ElementType
            }
            return type
        }

        private func RefStorageSlotType(slot RefStorageSlot) ITypeSymbol? ->
        this.RefStoragePositionType(slot.Symbol, slot.Depth)

        private func RefStorageIdentity(symbol ISymbol, receiver INamedTypeSymbol? = nil) ISymbol {
            if symbol is IMethodSymbol{ReducedFrom: {} original} method {
                if method.IsGenericMethod {
                    let arguments = Enumerable
                        .Range(0, method.Arity)
                        .Select((index int32) -> this.GetEffectiveMethodTypeArgument(method, index))
                        .ToArray()
                    let definition = original.ConstructedFrom
                    if receiver != nil {
                        for var index = 0; index < arguments.Length; index++ {
                            if this.TryGetProjectedTypeArgument(
                                definition.Parameters[0].Type,
                                receiver,
                                definition.TypeParameters[index],
                                this.context.Compilation,
                                out var inferred,
                                out var conflict,
                                includeAllArguments: true
                            ) &&
                                !conflict &&
                                inferred != nil &&
                                !(
                                inferred.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated &&
                                    NullableTypeArgumentViolatesTranslatedConstraints(definition.TypeParameters[index])
                            ) {
                                arguments[index] = inferred
                            }
                        }
                    }
                    return original.ConstructedFrom.Construct(
                        arguments.ToImmutableArray(),
                        arguments.Select((argument ITypeSymbol) -> argument.NullableAnnotation).ToImmutableArray()
                    )
                }
                return original
            }
            return symbol
        }

        private func RefStorageContractIsFrozen(symbol ISymbol?, depth int32) bool -> symbol != nil &&
            this.frozenRefStorageContracts?.TryGetValue(
            RefStorageIdentity(symbol).OriginalDefinition,
            out var positions
        ) == true &&
            positions.Contains(depth)

        private func RefStorageSlotIsFixed(slot RefStorageSlot) bool {
            let type = this.RefStorageSlotType(slot)
            // A nullable substitution already admits nil. Freezing prevents only new nullable layers.
            if type?.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                return false
            }
            if this.RefStorageContractIsFrozen(slot.Symbol, slot.Depth) ||
                (
                this.RefStoragePositionType(slot.Symbol.OriginalDefinition, slot.Depth)?.IsReferenceType != true &&
                    !(
                    slot.Depth == 0 && ObliviousNullabilityAnalyzer.IsSubstitutableMethodPosition(
                        slot.Symbol,
                        string.Empty,
                        valuePosition: true
                    )
                )
            ) {
                return true
            }
            if slot.Depth == 0 && type?.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.NotAnnotated {
                return !this.ShouldPromoteToNullableReference(slot.Symbol, checkRefStorage: false)
            }
            if slot.Depth == 0 && ObliviousNullabilityAnalyzer.IsTupleContractFixed(
                this.context.Compilation,
                slot.Symbol,
                string.Empty,
                this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            ) {
                return true
            }
            if type?.NullableAnnotation != Microsoft.CodeAnalysis.NullableAnnotation.NotAnnotated {
                return false
            }
            if slot.Symbol is ILocalSymbol local &&
                local
                .DeclaringSyntaxReferences
                .FirstOrDefault()
                ?.GetSyntax() is VariableDeclaratorSyntax{
                Parent: VariableDeclarationSyntax{Type: {IsVar: true}}
            } declaration {
                let owner = this.context.SourceCompilation(local)
                if owner == nil ||
                    !TranslationContext
                    .GetEffectiveSemanticModel(owner, declaration.SyntaxTree)
                    .GetNullableContext(declaration.SpanStart)
                    .HasFlag(NullableContext.AnnotationsEnabled) {
                    return false
                }
            }
            return !(slot.Depth == 1 && this.IsGeneratedArrayElementPromotedSink(slot.Symbol)) &&
                !this.IsWidenedArrayElementStorageCore(
                slot.Symbol,
                string.Join(".", Enumerable.Repeat("0", slot.Depth)),
                checkRefStorage: false
            )
        }

        private func FreezeRefStorageContracts() {
            // A fixed argument can freeze the generic declaration before any document emits it.
            let roots = this.refStorageSlots!!
                .Values
                .SelectMany((positions Dictionary[int32, RefStorageSlot]) -> positions.Values)
                .Select((slot RefStorageSlot) -> slot.Root())
                .Distinct()
                .ToList()
            var changed bool
            do {
                changed = false
                for root in roots {
                    root.EvaluatingArrays = true
                    var fixedContract bool
                    try {
                        fixedContract = root.Members.Any(this.RefStorageSlotIsFixed)
                    } finally {
                        root.EvaluatingArrays = false
                    }
                    if !fixedContract {
                        continue
                    }
                    for member in root.Members {
                        let symbol = member.Symbol.OriginalDefinition
                        if !this.frozenRefStorageContracts!!.TryGetValue(symbol, out var positions) {
                            positions = HashSet[int32]()
                            this.frozenRefStorageContracts!!.Add(symbol, positions)
                        }
                        changed |= positions.Add(member.Depth)
                    }
                }
            } while changed
        }

        private func ObliviousMethodReturnsNullableRefStorage(method IMethodSymbol) bool {
            for reference in method.DeclaringSyntaxReferences {
                let syntax = reference.GetSyntax()
                let tree = syntax.SyntaxTree
                if !this.context.Compilation.ContainsSyntaxTree(tree) {
                    continue
                }
                using let modelScope = this.context.UseSemanticModelForSymbol(tree, method)
                if modelScope == nil {
                    continue
                }
                for ret in syntax.DescendantNodes() {
                    let returnedExpr ExpressionSyntax? = switch ret {
                        case r is ReturnStatementSyntax when r.Expression != nil: r.Expression
                        case a is ArrowExpressionClauseSyntax when a.Parent == syntax: a.Expression
                        default: default(ExpressionSyntax?)
                    }
                    if returnedExpr == nil || !SymbolEqualityComparer.Default.Equals(
                        this.context.SemanticModel.GetEnclosingSymbol(returnedExpr.SpanStart),
                        method
                    ) {
                        continue
                    }
                    let returnedSymbol ISymbol? = this.context.GetSymbolInfo(Unparenthesize(returnedExpr)).Symbol
                    if returnedSymbol != nil && this.TryGetRefStorageSlot(returnedSymbol, 0) is {} slot &&
                        this.RefStorageIsNullable(slot, includeArrays: true) {
                        return true
                    }
                }
            }
            return false
        }

        private func RefStorageIsNullable(slot RefStorageSlot, includeArrays bool) bool {
            let root = slot.Root()
            if root.EvaluatingArrays {
                return false
            }
            // A cycle adds no evidence. Keep searching its other array and scalar sources.
            root.EvaluatingArrays = true
            try {
                if root.Members.Any(this.RefStorageSlotIsFixed) {
                    return false
                }
                for member in root.Members {
                    if this.linkedRefStoragePromotions.TryGetValue(
                        member.Symbol.OriginalDefinition,
                        out var positions
                    ) &&
                        positions.Contains(member.Depth) || this.RefStorageSlotType(member)?.NullableAnnotation ==
                    Microsoft.CodeAnalysis.NullableAnnotation.Annotated ||
                        (
                        member.Depth == 0 && this.ShouldPromoteToNullableReference(
                            member.Symbol,
                            checkRefStorage: false
                        )
                    ) {
                        return true
                    }
                }
                if includeArrays {
                    for member in root.Members {
                        if member.Depth > 0 && this.IsWidenedArrayElementStorage(
                            member.Symbol,
                            string.Join(".", Enumerable.Repeat("0", member.Depth))
                        ) {
                            return true
                        }
                    }
                }
                return false
            } finally {
                root.EvaluatingArrays = false
            }
        }

        private func RefStorageArrayIsNullable(symbol ISymbol, position string) bool {
            if this.TryGetRefStorageSlot(symbol, position.Split('.').Length) is {} slot {
                return this.RefStorageIsNullable(slot, includeArrays: false)
            }
            return false
        }

        // Issue #3501: file paths that appear in MORE THAN ONE repository
        // compilation — linked/shared sources whose translation must not
        // depend on which project is being translated.
        private func IsDeclaredInRepositorySharedDocument(symbol ISymbol?) bool {
            if this.context.RepositoryCompilations is not{Count: > 1} {
                return false
            }
            this.EnsureRepositorySharedDocumentPaths()
            for reference in symbol!!.DeclaringSyntaxReferences {
                let path string? = reference.SyntaxTree?.FilePath
                if !string.IsNullOrEmpty(path) && this.repositorySharedDocumentPaths!!.Contains(path) {
                    return true
                }
            }
            return false
        }

        private func EnsureRepositorySharedDocumentPaths() {
            if this.repositorySharedDocumentPaths != nil {
                return
            }
            if this.context.RepositoryCompilations is not{} repository {
                this.repositorySharedDocumentPaths = HashSet[string](StringComparer.OrdinalIgnoreCase)
                return
            }
            this.repositorySharedDocumentPaths = RepositorySharedDocumentPathsCache.GetValue(
                repository,
                (key object) -> {
                    let counts = Dictionary[string, int32](StringComparer.OrdinalIgnoreCase)
                    for compilation in cast[IReadOnlyList[CSharpCompilation]](key) {
                        for tree in compilation.SyntaxTrees {
                            if !string.IsNullOrEmpty(tree.FilePath) {
                                counts[tree.FilePath] = if counts.TryGetValue(tree.FilePath, out var n) {
                                    n + 1
                                } else {
                                    1
                                }
                            }
                        }
                    }
                    return counts
                        .Where((kv KeyValuePair[string, int32]) -> kv.Value > 1)
                        .Select((kv KeyValuePair[string, int32]) -> kv.Key)
                        .ToHashSet(StringComparer.OrdinalIgnoreCase)
                }
            )
        }

        // Issue #2521: sink lowering must use the target contract that G# will
        // actually bind, not consumer-side taint recorded for an imported
        // symbol. Only declarations emitted by this compilation can have their
        // contract widened by this compilation's promotion result. Project
        // references and CLR metadata retain their already-emitted contract.
        private func TargetWillRemainNonNullableReference(
            targetType ITypeSymbol?,
            targetSymbol ISymbol?,
            writtenValue ExpressionSyntax? = nil
        ) bool {
            if !(targetType != nil && targetType.IsReferenceType == true) ||
                targetType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                return false
            }
            if targetSymbol is IMethodSymbol returning && !SymbolEqualityComparer.Default.Equals(
                targetType,
                returning.ReturnType
            ) &&
                SymbolEqualityComparer.Default.Equals(
                targetType,
                ObliviousNullabilityAnalyzer.SymbolValueType(returning)
            ) &&
                this.AwaitedReturnIsTainted(targetType, returning) {
                return false
            }
            if this.InferredMethodAcceptsDeclaredNullableValue(targetSymbol, writtenValue) {
                return false
            }
            // Issue #5537: a parameter or element typed by a type argument of oblivious
            // container storage, or of a construction stored there, takes that argument's
            // nullable spelling (`List[string?].Add`, `[]string?` elements).
            if this.WritesObliviousContainerStorageElement(writtenValue) {
                return false
            }
            // ADR-0169 analyzer mode: an INamespaceSymbol target renders as
            // G#'s namespace display string, which the mapper forces to
            // `string?` (see CSharpTypeMapper.Map) — Roslyn's non-nullable
            // annotation on the C# side is not honored by the G# surface, so
            // the target never remains non-nullable and nullable arguments
            // need no `!!` bridge.
            if this.InAnalyzerApiMode && RoslynAnalyzerApiMap.IsNamespaceSymbolType(targetType) {
                return false
            }
            // Issue #3694: an `[AllowNull]` target is promoted from its own
            // declaration, so it widens in the project that emits it whether or
            // not that project is the one being translated here. Unlike the
            // evidence-driven promotions below, this one needs no
            // same-compilation gate — the referenced project's migrated
            // declaration is nullable too, so a nullable value needs no bridge.
            // Issue #5577: a target seen through a run project's emitted
            // reference is read from its source declaration, with the query the
            // null-argument pin rule uses.
            if ObliviousNullabilityAnalyzer.HasRunAllowNullWriteContract(
                targetSymbol,
                this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            ) {
                return false
            }
            // Issue #3865: an IMPORTED target with no nullable metadata at all
            // is oblivious, and gsc's import rule is the INVERSE of C#'s —
            // `ClrNullability.IsPositionNonNull` reads "non-null iff the byte is
            // 1", so oblivious AND absent metadata both map to `T?`. The
            // imported parameter/field therefore already accepts a nullable
            // value and no `!!` bridge is needed. This is the write-side mirror
            // of the read-side rule `IsImportedObliviousNullableMember` has
            // applied since issue #2113.
            //
            // ADR-0186 step 3 changed gsc's reading of such a target from `T?`
            // to the platform type `T!`. The answer here is unchanged: `T? → T!`
            // is an identity conversion (§3), so a nullable value still needs
            // no bridge.
            //
            // Getting this backwards is not a readability wart: `x!!` is a
            // RUNTIME assertion in G# (it lowers to `dup; brtrue; pop; newobj
            // NullReferenceException; throw`), unlike C#'s erased `x!`, so a
            // gratuitous assertion on a legitimately-null argument turns a legal
            // C# call into a crash that translate, compile and ILVerify all pass.
            if this.IsImportedObliviousNullableTarget(targetSymbol, targetType, writtenValue) {
                return false
            }
            // Issue #3886: the DECLARATION side deliberately never promotes a
            // variadic carrier — `TranslateParameter` gates promotion on
            // `!variadic` because "variadic params are never null-compared as a
            // whole" — so a `params T[]` parameter is always emitted `...T`,
            // whatever null evidence (`if (paths is null) throw`, a body
            // `paths == null` guard) the fixpoint recorded against it. Asking
            // `ShouldPromoteToNullableReference` about that parameter HERE
            // therefore reports a widening that the emitted G# signature does
            // not have, and the sink-contract check silently suppresses the
            // `!!` bridge every nullable argument to it needs. That is exactly
            // the migrated test/Compiler.Tests wall: `EmittedFixture.
            // LoadTogether(params string[] assemblyPaths)` opens with
            // `if (assemblyPaths is null) throw`, so every expanded call site
            // passing a promoted `string?` lost its bridge and produced GS0154
            // (plus, in that file, fifteen cascade "cannot find function"
            // errors on the error-typed result).
            //
            // Mirror the declaration rule: a variadic carrier's contract is
            // whatever its own annotation says, never a promoted one. Issue
            // #3888 adds one deliberately separate exception: when this query
            // is for the expanded ELEMENT position and that position's own
            // evidence widened `...T` to `...T?`, no bridge is needed.
            //
            // Issue #4128: that exception must carry the same-run gate the
            // ordinary-parameter tail below already applies. #3888's evidence
            // is a PREDICTION about the `...T?` this run will emit, and
            // `IsParamsElementTainted` keys its edges on the owning method's
            // documentation-comment ID, which an imported declaration has too
            // — so a call site here passing a promoted `T?` taints the element
            // position of `System.Type.MakeGenericType(params Type[])` itself,
            // and the prediction then suppresses the very bridge that argument
            // needs. That is circular for a frozen target: gsc imports the BCL
            // carrier as `...Type` from its nullable metadata and nothing this
            // translator decides can widen it, so the migrated
            // test/Core.Tests `openTask.MakeGenericType(element)` lost its `!!`
            // and produced GS0155. Trust the widening only where this run
            // actually emits the declaration.
            if IsVariadicCarrierParameter(targetSymbol) {
                // Issue #5537: the shared storage rule spells the element of a
                // `params` parameter that receives oblivious container storage
                // `T?`, so an expanded nullable argument needs no bridge.
                if targetSymbol is IParameterSymbol promotedParameter && SymbolEqualityComparer.Default.Equals(
                    targetType,
                    GetParamsElementType(promotedParameter)
                ) &&
                    this.ObliviousParamsElementIsPromoted(promotedParameter) {
                    return false
                }
                return !(targetSymbol is IParameterSymbol{Type: IArrayTypeSymbol array} paramsParameter) ||
                    (paramsParameter.OriginalDefinition.Type as IArrayTypeSymbol)
                    ?.ElementType
                    .IsReferenceType != true ||
                    !SymbolEqualityComparer.Default.Equals(targetType, array.ElementType) ||
                    this.TargetContractIsFrozenInMetadata(paramsParameter) ||
                    !ObliviousNullabilityAnalyzer.IsParamsElementTainted(
                    this.context.Compilation,
                    paramsParameter,
                    this.context.RepositoryCompilations ?? this.context.SiblingCompilations
                )
            }
            let targetDeclaredInThisCompilation = targetSymbol?.DeclaringSyntaxReferences.Any(
                (reference SyntaxReference) -> this.context.Compilation.ContainsSyntaxTree(reference.SyntaxTree)
            ) == true ||
                (
                targetSymbol is IFieldSymbol{AssociatedSymbol: {} associatedSymbol} &&
                    associatedSymbol.DeclaringSyntaxReferences.Any(
                    (reference SyntaxReference) -> this.context.Compilation.ContainsSyntaxTree(reference.SyntaxTree)
                )
            )
            // Issue #5508: a member another project of THIS run emits, seen here
            // through that project's reference assembly, carries the widening the
            // producer decided from the same run-wide evidence.
            if !targetDeclaredInThisCompilation && ObliviousNullabilityAnalyzer.IsNullArgumentTarget(
                this.context.Compilation,
                targetSymbol,
                this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            ) {
                return false
            }
            return !(targetDeclaredInThisCompilation && this.IsTranslatorWidenedDeclaration(targetSymbol))
        }

        // The callee must own the slot, with no dependencies elsewhere in its signature contract.
        private func InferredMethodAcceptsDeclaredNullableValue(target ISymbol?, value ExpressionSyntax?) bool {
            if value == nil ||
                target is not IParameterSymbol{RefKind: RefKind.None} parameter ||
                parameter.OriginalDefinition.Type is not ITypeParameterSymbol typeParameter ||
                parameter.ContainingSymbol is not IMethodSymbol{ReducedFrom: nil} method ||
                !SymbolEqualityComparer.Default.Equals(
                typeParameter.DeclaringMethod?.OriginalDefinition,
                method.OriginalDefinition
            ) ||
                !this.SinkInfersTypeFromValue(parameter, value) ||
                CallResultMentionsTypeParameter(method, typeParameter) ||
                method
                .OriginalDefinition
                .Parameters
                .Any(
                (other IParameterSymbol) -> other.Ordinal != parameter.Ordinal &&
                    MentionsTypeParameter(other.Type, typeParameter)
            ) ||
                method
                .OriginalDefinition
                .TypeParameters
                .Any(
                (other ITypeParameterSymbol) -> other.ConstraintTypes.Any(
                    (constraint ITypeSymbol) -> MentionsTypeParameter(constraint, typeParameter)
                )
            ) {
                return false
            }
            if OutermostTransparentNode(value, stopAtAssignment: true)?.Parent is not ArgumentSyntax argument ||
                argument.Parent?.Parent is not InvocationExpressionSyntax invocation ||
                !SymbolEqualityComparer.Default.Equals(this.GetArgumentParameter(argument), parameter) ||
                this.InvocationEmitsTypeArguments(invocation, method) {
                return false
            }
            // Roslyn's constructed argument can omit the nullable annotation on captured storage.
            // This exception is for an annotated reference type parameter, not flow-narrowed concrete references.
            let declared = this.GetDeclaredValueType(Unparenthesize(value))
            return declared is ITypeParameterSymbol{IsReferenceType: true} &&
                declared.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated &&
                SymbolEqualityComparer.Default.Equals(
                declared,
                this.GetEffectiveMethodTypeArgument(method, typeParameter.Ordinal)
            )
        }

        private func CoalesceAssignmentTargetIsNonNullInGSharp(assignment AssignmentExpressionSyntax) bool {
            let left ExpressionSyntax? = Unparenthesize(assignment.Left)
            if left == nil || left is ElementAccessExpressionSyntax {
                return false
            }
            let target ISymbol? = this.GetProjectedAssignmentTarget(left, this.context.GetSymbolInfo(left).Symbol)
            if target is ILocalSymbol local &&
                this.state.EmittedLocalStorageAcceptsNil.TryGetValue(local, out var acceptsNil) {
                return !acceptsNil
            }
            return this.AssignmentResultHasNonNullStaticType(assignment)
        }

        // Issue #4843: whether <paramref name="parameter"/> is declared as one of
        // an IMPORTED, OBLIVIOUS method's own type parameters
        // (`DecodeSignature<TType, TGenericContext>(provider, TGenericContext
        // genericContext)`), on a call whose type arguments are inferred, and
        // that type parameter does not appear in the method's return type.
        // gsc reads such a position as a platform type: the argument is not
        // checked against Roslyn's substituted `object`, and no result carries
        // the inferred argument onward. A `T?` value therefore needs no bridge,
        // and a runtime `!!` would turn a legal C# null forward into a
        // NullReferenceException (the migrated test/Core.Tests
        // CorePublicApiSnapshotTests). Everything else keeps its bridge: an
        // annotated method (`Assert.Contains<T>`), an explicit type argument
        // (`Identity<SyntaxNode>(x)`), a type parameter the result depends on
        // (`List<string> names = Wrap(x)`), and a CLASS type parameter
        // (`List<string>.Add(T)`), which the receiver fixes before the
        // argument is seen. A constrained type parameter and a reduced
        // extension invocation (whose `this` receiver is not in the parameter
        // list) keep their bridge: gsc would reject a nullable type argument
        // against the constraint, and the receiver's variance goes unexamined.
        private func IsObliviousImportedInferredTypeParameterTarget(
            parameter IParameterSymbol,
            argumentExpression ExpressionSyntax
        ) bool {
            let original = parameter.OriginalDefinition
            let declared = if this.IsExpandedParamsArgument(argumentExpression, parameter) {
                GetParamsElementType(original) ?? original.Type
            } else {
                original.Type
            }
            if !(declared is ITypeParameterSymbol typeParameter) ||
                typeParameter.TypeParameterKind != TypeParameterKind.Method ||
                original.ContainingSymbol is not IMethodSymbol method ||
                method.ReducedFrom != nil ||
                typeParameter.HasReferenceTypeConstraint ||
                typeParameter.HasValueTypeConstraint ||
                typeParameter.HasNotNullConstraint ||
                typeParameter.HasConstructorConstraint ||
                typeParameter.ConstraintTypes.Length > 0 ||
                !this.IsInferredGenericParameterTarget(parameter, argumentExpression) ||
                !this.TargetContractIsFrozenInMetadata(parameter) {
                return false
            }
            // The inferred argument must not reach a result, and every other
            // parameter that mentions it may do so only through an INVARIANT
            // type argument: there the argument itself (`this` as an
            // `ISignatureTypeProvider<string, object>`) fixes the type
            // argument. A covariant or array position (`Assert.Contains<T>(T,
            // IEnumerable<T>)`) lets the value widen the element instead, so
            // those keep their bridge.
            return !MentionsTypeParameter(method.ReturnType, typeParameter) && method.Parameters.All(
                (other IParameterSymbol) -> SymbolEqualityComparer.Default.Equals(other, original) ||
                    !MentionsTypeParameter(other.Type, typeParameter) ||
                    MentionsTypeParameterOnlyInvariantly(other.Type, typeParameter)
            )
        }

        // Issue #3865: true when <paramref name="targetSymbol"/> is a WRITE sink
        // (parameter, field or property) that exists only as CLR metadata and
        // whose own declared reference type carries no nullable annotation.
        //
        // Scope, and why each restriction is load-bearing:
        //
        //  * Metadata only. A symbol with any `DeclaringSyntaxReference`, or one
        //    declared in an assembly cs2gs is itself migrating, gets a G#
        //    declaration whose nullability this translator decides
        //    (`ShouldPromoteToNullableReference`); an oblivious source parameter
        //    can legitimately be emitted non-nullable, and a nullable argument to
        //    it really does need the bridge. Only a contract already frozen in
        //    metadata is read by gsc's import rule.
        //  * ORIGINAL definition's type. `List<string>.Add(T item)` substitutes
        //    to `string`, but the DECLARED parameter type is the type parameter
        //    `T`, whose `NullableAnnotation.None` says nothing about
        //    obliviousness — gsc binds the substituted `string` as non-null. Only
        //    a member whose own declared type is a concrete oblivious reference
        //    type qualifies, exactly as `IsImportedObliviousNullableMember` scopes
        //    the read side.
        private func IsImportedObliviousNullableTarget(
            targetSymbol ISymbol?,
            targetType ITypeSymbol? = nil,
            writtenValue ExpressionSyntax? = nil
        ) bool {
            if targetSymbol is IMethodSymbol method && writtenValue != nil && this.ResultLambda(
                method,
                writtenValue
            ) is {} lambda &&
                !this.LambdaHasExplicitDelegateCast(lambda) {
                let sink = this.ResolveValueSink(lambda)
                if sink != nil && this.TargetContractIsFrozenInMetadata(sink) {
                    let declaredDelegate ITypeSymbol? = switch sink.OriginalDefinition {
                        case parameter is IParameterSymbol: GetParamsElementType(parameter) ?? parameter.Type
                        case field is IFieldSymbol: field.Type
                        case property is IPropertySymbol: property.Type
                        case owner is IMethodSymbol: owner.ReturnType
                        default: default(ITypeSymbol?)
                    }
                    let delegateType = this.UnwrapExpressionTreeDelegateType(declaredDelegate) as INamedTypeSymbol
                    var declaredReturn = GetEffectiveReturnType(
                        delegateType?.DelegateInvokeMethod?.ReturnType,
                        lambda.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword)
                    )
                    if this.ResolveLambdaResultTuplePath(lambda, writtenValue, nil) is {} path {
                        declaredReturn = this.GetTupleElementTypeAtPath(declaredReturn, path)
                    }
                    return ObliviousNullabilityAnalyzer.IsObliviousConcreteReferencePosition(declaredReturn)
                }
                return false
            }
            if !(
                (targetSymbol is IParameterSymbol || targetSymbol is IFieldSymbol || targetSymbol is IPropertySymbol)
            ) {
                return false
            }
            if !this.TargetContractIsFrozenInMetadata(targetSymbol) {
                return false
            }
            let original = targetSymbol!!.OriginalDefinition
            let declaredType ITypeSymbol? = switch original {
                case parameter is IParameterSymbol: if targetType != nil &&
                    targetSymbol is IParameterSymbol constructedParameter &&
                    SymbolEqualityComparer.Default.Equals(targetType, GetParamsElementType(constructedParameter)) {
                    GetParamsElementType(parameter) ?? parameter.Type
                } else {
                    parameter.Type
                }
                case field is IFieldSymbol: field.Type
                case property is IPropertySymbol: property.Type
                default: default(ITypeSymbol?)
            }
            return ObliviousNullabilityAnalyzer.IsObliviousConcreteReferencePosition(declaredType)
        }

        // Issue #4146 (Copilot review of #4128's fix): the assembly IDENTITIES
        // (name + version + culture + public key token — not the bare simple
        // name) this migration run emits: the current compilation's own
        // assembly plus every repository/sibling compilation's. A simple-name
        // string collision (two differently-versioned or differently-signed
        // assemblies sharing a name) would otherwise misclassify a frozen BCL
        // contract as "emitted this run" and suppress a null-bridge the
        // emitted code actually needs — a variant of #4128 itself.
        //
        // Built lazily once per document and reused by every
        // `TargetContractIsFrozenInMetadata` call instead of re-scanning
        // `RepositoryCompilations`/`SiblingCompilations` on each call, the
        // same lazy-cache-on-the-visitor shape as
        // `repositorySharedDocumentPaths` above (`IsDeclaredInRepositorySharedDocument`).
        private func EmittedAssemblyIdentities() HashSet[AssemblyIdentity]? {
            if this.emittedAssemblyIdentities == nil {
                this.emittedAssemblyIdentities = HashSet[AssemblyIdentity]{this.context.Compilation.Assembly.Identity}
                for compilation in this.context.RepositoryCompilations ??
                    this.context.SiblingCompilations ??
                    cast[IReadOnlyList[CSharpCompilation]](Array.Empty[CSharpCompilation]()) {
                    this.emittedAssemblyIdentities!!.Add(compilation.Assembly.Identity)
                }
            }
            return this.emittedAssemblyIdentities!!
        }

        // Issue #4128: whether <paramref name="targetSymbol"/>'s nullable
        // contract is already FROZEN — a declaration no project in this
        // migration run emits, so gsc reads its contract from CLR metadata and
        // nothing this translator decides (promotion of the parameter, of a
        // params element, of anything) can widen it.
        //
        // A symbol with any `DeclaringSyntaxReference` is source this run
        // translates. A syntax-less symbol whose containing assembly IDENTITY
        // matches this compilation's or any other compilation loaded in the
        // run (see `EmittedAssemblyIdentities()` above — compared structurally,
        // not by simple name, per the #4146 review) is a sibling/repository
        // project loaded as a plain metadata reference — cs2gs is emitting its
        // declaration too, so its contract is not frozen either. Everything
        // else (the BCL, NuGet packages) is.
        //
        // Extracted from `IsImportedObliviousNullableTarget` (issue #3865),
        // which asks the same same-run question before reading the frozen
        // annotation; the params-element exception in
        // `TargetWillRemainNonNullableReference` needs the question without the
        // obliviousness half.
        private func TargetContractIsFrozenInMetadata(targetSymbol ISymbol?) bool {
            let original ISymbol? = targetSymbol?.OriginalDefinition
            if original == nil || !original.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                return false
            }
            return original.ContainingAssembly?.Identity is not{} assemblyIdentity ||
                !this.EmittedAssemblyIdentities()!!.Contains(assemblyIdentity)
        }

        // A skipped source-generated property is recreated from its hand-written
        // backing field by gsgen. Carry the property's nullable target contract
        // back to that emitted field so the recreated property has the same type.
        private func PromoteIfGeneratedPropertyTargetNullable(
            type GTypeReference?,
            field IFieldSymbol?
        ) GTypeReference? {
            if type == nil ||
                type.IsNullable ||
                field?.Type is not{IsReferenceType: true} ||
                field.Type.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                return type
            }
            for property in field.ContainingType.GetMembers().OfType[IPropertySymbol]() {
                if !this.ShouldPromoteToNullableReference(property) {
                    continue
                }
                for reference in property.DeclaringSyntaxReferences {
                    if !HasAutoGeneratedHeader(reference.SyntaxTree) ||
                        reference.GetSyntax() is not PropertyDeclarationSyntax declaration {
                        continue
                    }
                    using let modelScope = this.context.UseSemanticModelForSymbol(reference.SyntaxTree, property)
                    if modelScope == nil {
                        continue
                    }
                    if declaration
                        .DescendantNodes()
                        .OfType[IdentifierNameSyntax]()
                        .Any((identifier IdentifierNameSyntax) -> this.BindsTo(identifier, field)) {
                        return MakeNullable(type)
                    }
                }
            }
            return type
        }

        // The syntax region a symbol's null usage is searched in: the whole
        // enclosing method for a parameter, the whole declaring type for a field,
        // and the enclosing method body block for a local.
        private func GetNullabilityScope(symbol ISymbol?) SyntaxNode? {
            switch symbol {
                case parameter is IParameterSymbol {
                    let owner ISymbol? = switch parameter.ContainingSymbol {
                        case property is IPropertySymbol: property.PartialImplementationPart ?? property
                        default: parameter.ContainingSymbol
                    }
                    let syntax = owner?.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
                    return if syntax == nil {
                        nil
                    } else {
                        TranslationContext.GetEffectiveDeclaration(syntax, this.context.SourceCompilation(owner!!))
                    }
                }
                case field is IFieldSymbol {
                    let fieldDecl = field.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
                    return fieldDecl?.Ancestors().FirstOrDefault((a SyntaxNode) -> a is TypeDeclarationSyntax) ??
                        field.ContainingType?.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
                }
                case property is IPropertySymbol {
                    return property.ContainingType?.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
                }
                case method is IMethodSymbol {
                    if method.MethodKind == MethodKind.LocalFunction {
                        return method
                            .DeclaringSyntaxReferences
                            .FirstOrDefault()
                            ?.GetSyntax()
                            .Ancestors()
                            .FirstOrDefault((a SyntaxNode) -> a is BlockSyntax)
                    }
                    return method.ContainingType?.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
                }
                case local is ILocalSymbol {
                    let declaration SyntaxNode? = local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
                    // Issue #4826: a local inside a lambda belongs to that
                    // lambda's block, not the outer method block. Crossing the
                    // lambda boundary hides its nullable consumers from scans
                    // that deliberately skip nested functions. Issue #5964: a
                    // pattern variable in an expression body, an expression
                    // lambda, or a member initializer has no block; its scope
                    // is that body or member.
                    return declaration?.Ancestors().FirstOrDefault(
                        (a SyntaxNode) -> a is BlockSyntax or
                            ArrowExpressionClauseSyntax or
                            AnonymousFunctionExpressionSyntax or
                            BaseMethodDeclarationSyntax or
                            AccessorDeclarationSyntax or
                            BaseFieldDeclarationSyntax or
                            PropertyDeclarationSyntax
                    )
                }
                default {
                    return nil
                }
            }
        }

        shared {
            // Issue #4356 follow-up: DeclaringCompilationPromotes' usage-scan
            // results, per declaring compilation (see there).
            private let DeclaringUsageScans ObliviousNullabilityAnalyzer.ScopedCompilationCache[
                ConcurrentDictionary[ISymbol, bool]
            ] = ObliviousNullabilityAnalyzer.ScopedCompilationCache[ConcurrentDictionary[ISymbol, bool]]()

            private let RefStorageCaches ConditionalWeakTable[object, RefStorageCatalogCache] = ConditionalWeakTable[
                object,
                RefStorageCatalogCache
            ]()

            private let RepositorySharedDocumentPathsCache ConditionalWeakTable[
                object,
                HashSet[string]
            ] = ConditionalWeakTable[object, HashSet[string]]()

            private let EnvelopeCompilationIndices ObliviousNullabilityAnalyzer.ScopedCompilationCache[
                EnvelopeCompilationWriteIndex
            ] = ObliviousNullabilityAnalyzer.ScopedCompilationCache[EnvelopeCompilationWriteIndex]()

            private let EnvelopeScopeIndices ObliviousNullabilityAnalyzer.ScopedCompilationCache[
                ConditionalWeakTable[SyntaxNode, EnvelopeScopeWriteIndex]
            ] = ObliviousNullabilityAnalyzer.ScopedCompilationCache[
                ConditionalWeakTable[SyntaxNode, EnvelopeScopeWriteIndex]
            ]()

            private func EffectiveDefaultParameter(parameter IParameterSymbol) IParameterSymbol -> switch parameter
                .ContainingSymbol {
                case method is IMethodSymbol{
                    PartialDefinitionPart: IMethodSymbol definition
                } when parameter.Ordinal >= 0 &&
                    parameter.Ordinal < definition.Parameters.Length: definition.Parameters[parameter.Ordinal]
                case property is IPropertySymbol{
                    PartialDefinitionPart: IPropertySymbol definition
                } when parameter.Ordinal >= 0 &&
                    parameter.Ordinal < definition.Parameters.Length: definition.Parameters[parameter.Ordinal]
                default: parameter
            }

            private func PartialCounterpart(symbol ISymbol?) ISymbol? -> switch symbol {
                case property is IPropertySymbol: property.PartialDefinitionPart ?? property.PartialImplementationPart
                case parameter is IParameterSymbol: switch PartialCounterpart(parameter.ContainingSymbol) {
                    case property is IPropertySymbol when parameter.Ordinal >= 0 &&
                        parameter.Ordinal < property.Parameters.Length: property.Parameters[parameter.Ordinal]
                    default: default(ISymbol?)
                }
                default: default(ISymbol?)
            }

            private func PartialPartnerAllowsObliviousPromotion(symbol ISymbol?) bool -> PartialCounterpart(
                symbol
            ) is not{} counterpart ||
                PromotableDeclaredType(counterpart)?.NullableAnnotation != Microsoft
                .CodeAnalysis
                .NullableAnnotation
                .NotAnnotated

            // The #1072 usage scan proper: whether `scope` compares `symbol` with
            // `null`, assigns it `null`, coalesces a local, tests it `is null`, or
            // initializes it to `null`. `model` binds `scope`'s tree — this
            // compilation's own model, or (for a member another project of the run
            // declares, see DeclaringCompilationPromotes) the declaring
            // compilation's, so the consumer asks exactly what the producer asked.
            private func ScopeUsesAsNullable(declaringModel SemanticModel, symbol ISymbol?, $scope SyntaxNode?) bool {
                let counterpart ISymbol? = PartialCounterpart(symbol)
                let scopes IEnumerable[SyntaxNode] = if $scope is TypeDeclarationSyntax &&
                    symbol?.ContainingType is {} containing {
                    containing
                        .DeclaringSyntaxReferences
                        .Where(
                        (reference SyntaxReference) -> declaringModel.Compilation.ContainsSyntaxTree(
                            reference.SyntaxTree
                        )
                    )
                        .Select((reference SyntaxReference) -> reference.GetSyntax())
                } else {
                    []SyntaxNode{$scope!!}
                }
                for root in scopes.SelectMany(
                    (source SyntaxNode) ->
                    TranslationContext.GetEffectiveScopeRoots(source, declaringModel.Compilation)
                ) {
                    let model = TranslationContext.GetEffectiveSemanticModel(
                        declaringModel.Compilation,
                        root.SyntaxTree
                    )
                    let BindsTo = func (expression ExpressionSyntax) bool {
                        return model.GetSymbolInfo(Unparenthesize(expression)!!).Symbol is {} bound &&
                            (
                            SymbolEqualityComparer.Default.Equals(bound, symbol) ||
                                (counterpart != nil && SymbolEqualityComparer.Default.Equals(bound, counterpart))
                        )
                    }
                    for node in TranslationContext.GetEffectiveNodes(root, declaringModel.Compilation) {
                        switch node {
                            case binary is BinaryExpressionSyntax when binary.IsKind(SyntaxKind.EqualsExpression) ||
                                binary.IsKind(SyntaxKind.NotEqualsExpression) {
                                if (IsNullLiteral(binary.Right) && BindsTo(binary.Left)) ||
                                    (IsNullLiteral(binary.Left) && BindsTo(binary.Right)) {
                                    return true
                                }
                            }
                            case assignment is AssignmentExpressionSyntax when assignment.IsKind(
                                SyntaxKind.SimpleAssignmentExpression
                            ) &&
                                BindsTo(assignment.Left) &&
                                IsNullOrSuppressedNull(assignment.Right) {
                                return true
                            }
                            case coalesceAssignment is AssignmentExpressionSyntax when coalesceAssignment.IsKind(
                                SyntaxKind.CoalesceAssignmentExpression
                            ) &&
                                BindsTo(coalesceAssignment.Left) {
                                return true
                            }
                            case coalesce is BinaryExpressionSyntax when coalesce.IsKind(
                                SyntaxKind.CoalesceExpression
                            ) &&
                                symbol is ILocalSymbol &&
                                BindsTo(coalesce.Left) {
                                return true
                            }
                            case isPattern is IsPatternExpressionSyntax when BindsTo(isPattern.Expression) &&
                                IsNullConstantPattern(isPattern.Pattern) {
                                return true
                            }
                            case declarator is VariableDeclaratorSyntax when declarator.Initializer != nil &&
                                IsNullOrSuppressedNull(declarator.Initializer!!.Value) &&
                                SymbolEqualityComparer.Default.Equals(model.GetDeclaredSymbol(declarator), symbol) {
                                return true
                            }
                        }
                    }
                }
                return false
            }

            // Promotes <paramref name="type"/> to its nullable (`T?`) form when the
            // symbol it renders is declared as a non-nullable reference/array type yet
            // is used as nullable in its scope (issue #1072). Value types and
            // already-nullable types are left untouched: this pass only covers
            // reference-type/array null-comparison and null-assignment.
            // True for a `T?`-annotated reference type, array, or (interface/
            // unconstrained) type parameter — the forms whose `?` the G# type mapper
            // preserves and which inference over a non-null initializer would drop.
            private func IsAnnotatedNullableReference(type ITypeSymbol?) bool -> type?.NullableAnnotation == Microsoft
                .CodeAnalysis
                .NullableAnnotation
                .Annotated &&
                CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(type)

            private func HasExplicitTypeArguments(callee ExpressionSyntax) bool -> switch callee {
                case _ is GenericNameSyntax: true
                case member is MemberAccessExpressionSyntax: HasExplicitTypeArguments(member.Name)
                case binding is MemberBindingExpressionSyntax: HasExplicitTypeArguments(binding.Name)
                default: false
            }

            private func LambdaParameterIndex(
                lambda AnonymousFunctionExpressionSyntax,
                parameter ParameterSyntax
            ) int32 {
                let list = switch lambda {
                    case paren is ParenthesizedLambdaExpressionSyntax: paren.ParameterList?.Parameters
                    case anonymous is AnonymousMethodExpressionSyntax: anonymous.ParameterList?.Parameters
                    default: nil
                }
                return list?.IndexOf(parameter) ?? 0
            }

            private func GetDelegateInvokeMethod(targetType ITypeSymbol?) IMethodSymbol? {
                var targetType = targetType
                if targetType is INamedTypeSymbol expression &&
                    expression.OriginalDefinition.MetadataName == "Expression`1" &&
                    expression.TypeArguments.Length == 1 &&
                    expression.DelegateInvokeMethod == nil &&
                    expression.ContainingNamespace?.ToDisplayString() == "System.Linq.Expressions" {
                    targetType = expression.TypeArguments[0]
                }
                return (targetType as INamedTypeSymbol)?.DelegateInvokeMethod
            }

            // The <paramref name="index"/>th arrow-parameter type of a delegate-typed
            // (or `Expression<TDelegate>`-typed) callee parameter, or null when the
            // shape is not a delegate at all.
            private func DelegateParameterTypeAt(parameterType ITypeSymbol, index int32) ITypeSymbol? {
                let invoke IMethodSymbol? = GetDelegateInvokeMethod(parameterType)
                return if invoke != nil && index >= 0 && index < invoke.Parameters.Length {
                    invoke.Parameters[index].Type
                } else {
                    default(ITypeSymbol?)
                }
            }

            // True when <paramref name="type"/> mentions a METHOD type parameter
            // anywhere — i.e. one the enclosing call has to infer. A CLASS type
            // parameter is already fixed by the receiver and is not an inference
            // input here.
            private func MentionsMethodTypeParameter(type ITypeSymbol?) bool -> switch type {
                case parameter is ITypeParameterSymbol: parameter.TypeParameterKind == TypeParameterKind.Method
                case array is IArrayTypeSymbol: MentionsMethodTypeParameter(array.ElementType)
                case pointer is IPointerTypeSymbol: MentionsMethodTypeParameter(pointer.PointedAtType)
                case named is INamedTypeSymbol: named.TypeArguments.Any(MentionsMethodTypeParameter)
                default: false
            }

            private func GetMetadataTypeName(type INamedTypeSymbol) string {
                let parts = List[string]()
                for var current INamedTypeSymbol? = type; current != nil; current = current!!.ContainingType {
                    parts.Insert(0, current.MetadataName)
                }
                let nested = string.Join("+", parts)
                return if type.ContainingNamespace is {IsGlobalNamespace: false} ns {
                    ns.ToDisplayString() + "." + nested
                } else {
                    nested
                }
            }

            // Issue #914: whether <paramref name="expression"/> is a bare `null` /
            // `null!` literal or a `default` / `default(T)` expression — the direct
            // null-argument forms used to detect a null flowing into a delegate
            // parameter position.
            private func IsNullOrDefaultLiteral(expression ExpressionSyntax?) bool {
                return switch expression {
                    case literalExpressionSyntax is LiteralExpressionSyntax when literalExpressionSyntax.RawKind == int32(
                        SyntaxKind.NullLiteralExpression
                    ): true
                    case literalExpressionSyntax is LiteralExpressionSyntax when literalExpressionSyntax.RawKind == int32(
                        SyntaxKind.DefaultLiteralExpression
                    ): true
                    case _ is DefaultExpressionSyntax: true
                    case PostfixUnaryExpressionSyntax{
                        RawKind: int32(SyntaxKind.SuppressNullableWarningExpression)
                    } suppress: IsNullOrDefaultLiteral(suppress.Operand)
                    case paren is ParenthesizedExpressionSyntax: IsNullOrDefaultLiteral(paren.Expression)
                    default: false
                }
            }

            // The declared type that `ShouldPromoteToNullableReference` would render `T?`.
            private func PromotableDeclaredType(symbol ISymbol?) ITypeSymbol? ->
            ObliviousNullabilityAnalyzer.SymbolDeclaredType(symbol)

            /// Issue #3501: maps a positional record's synthesized property back to
            /// the primary-constructor parameter it was generated from (both
            /// symbols share the SAME (cref:ParameterSyntax) declaration).
            /// Any other symbol is returned unchanged.
            private func NormalizePositionalRecordProperty(symbol ISymbol?) ISymbol? {
                if symbol is IPropertySymbol{ContainingType: {IsRecord: true} owner} property {
                    if property
                        .DeclaringSyntaxReferences
                        .FirstOrDefault()
                        ?.GetSyntax() is ParameterSyntax declaringParameter {
                        for constructor in owner.InstanceConstructors {
                            for parameter in constructor.Parameters {
                                if parameter.Name == property.Name &&
                                    parameter
                                    .DeclaringSyntaxReferences
                                    .FirstOrDefault()
                                    ?.GetSyntax() == declaringParameter {
                                    return parameter
                                }
                            }
                        }
                    } else if property.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                        // Cross-project positional record properties have no local syntax
                        // reference; match the non-copy constructor parameter with the same name and type.
                        for constructor in owner.InstanceConstructors {
                            if constructor.Parameters.Length == 1 && SymbolEqualityComparer.Default.Equals(
                                constructor.Parameters[0].Type,
                                owner
                            ) {
                                continue
                            }
                            for parameter in constructor.Parameters {
                                if parameter.Name == property.Name && SymbolEqualityComparer.Default.Equals(
                                    parameter.Type,
                                    property.Type
                                ) {
                                    return parameter
                                }
                            }
                        }
                    }
                }
                return symbol
            }

            private func IsStoredMemberNullabilitySymbol(symbol ISymbol?) bool {
                if symbol is IFieldSymbol || symbol is IPropertySymbol {
                    return true
                }
                return symbol is IParameterSymbol parameter &&
                    parameter.ContainingSymbol is IMethodSymbol method &&
                    method.MethodKind == MethodKind.Constructor &&
                    method.ContainingType.IsRecord
            }

            private func ParameterArgumentPreventsNullableInference(
                declaredType ITypeSymbol?,
                actualType ITypeSymbol?,
                positions ObliviousPositionSet?,
                target ITypeParameterSymbol,
                variance VarianceKind
            ) bool {
                if declaredType is ITypeParameterSymbol candidate {
                    if candidate.TypeParameterKind != target.TypeParameterKind ||
                        candidate.Ordinal != target.Ordinal ||
                        candidate.Name != target.Name {
                        return false
                    }
                    let promotedNullable = positions != nil &&
                        (positions.Nullable.Contains("") || positions.Platform.Contains(""))
                    return (variance is VarianceKind.None or VarianceKind.In) &&
                        !promotedNullable &&
                        actualType != nil &&
                        actualType.NullableAnnotation != Microsoft.CodeAnalysis.NullableAnnotation.Annotated
                }
                if declaredType is IArrayTypeSymbol declaredArray {
                    return ParameterArgumentPreventsNullableInference(
                        declaredArray.ElementType,
                        (actualType as IArrayTypeSymbol)?.ElementType,
                        if positions == nil {
                            default(ObliviousPositionSet?)
                        } else {
                            Subtree(positions, "0")
                        },
                        target,
                        VarianceKind.None
                    )
                }
                if declaredType is IPointerTypeSymbol declaredPointer {
                    return ParameterArgumentPreventsNullableInference(
                        declaredPointer.PointedAtType,
                        (actualType as IPointerTypeSymbol)?.PointedAtType,
                        nil,
                        target,
                        VarianceKind.None
                    )
                }
                if declaredType is not INamedTypeSymbol declaredNamed || FlatTypeArguments(declaredNamed).Count == 0 {
                    return false
                }
                var effectiveDeclared INamedTypeSymbol = declaredNamed
                var matchingActual INamedTypeSymbol? = FindMatchingNamedTypeInHierarchy(
                    actualType,
                    declaredNamed.OriginalDefinition
                )
                if matchingActual == nil &&
                    variance == VarianceKind.In &&
                    actualType is INamedTypeSymbol actualNamed &&
                    FlatTypeArguments(actualNamed).Count > 0 &&
                    FindMatchingNamedTypeInHierarchy(
                    declaredNamed,
                    actualNamed.OriginalDefinition
                ) is {} matchedDeclared {
                    effectiveDeclared = matchedDeclared
                    matchingActual = actualNamed
                }
                let declaredArguments = FlatTypeArguments(effectiveDeclared)
                let actualArguments List[ITypeSymbol]? = if matchingActual != nil {
                    FlatTypeArguments(matchingActual)
                } else {
                    default(List[ITypeSymbol]?)
                }
                let containingOffset = if effectiveDeclared.ContainingType != nil {
                    FlatTypeArguments(effectiveDeclared.ContainingType).Count
                } else {
                    0
                }
                let view = if positions != nil && actualType != nil {
                    ViewPositions(actualType, effectiveDeclared.OriginalDefinition, positions)
                } else {
                    nil
                }
                for var flatIndex = 0; flatIndex < declaredArguments.Count; flatIndex++ {
                    let declaredArgument = declaredArguments[flatIndex]
                    let actualArgument ITypeSymbol? = if actualArguments != nil && flatIndex < actualArguments.Count {
                        actualArguments[flatIndex]
                    } else {
                        default(ITypeSymbol?)
                    }
                    let argumentPositions ObliviousPositionSet? = if view != nil && flatIndex < view.Count {
                        view[flatIndex].Positions
                    } else if positions == nil {
                        default(ObliviousPositionSet?)
                    } else {
                        Subtree(positions, IndexPosition(flatIndex))
                    }
                    let parameterVariance = if flatIndex < containingOffset {
                        VarianceKind.None
                    } else if effectiveDeclared.IsTupleType {
                        VarianceKind.Out
                    } else {
                        effectiveDeclared.TypeParameters[flatIndex - containingOffset].Variance
                    }
                    let composedVariance = if variance == VarianceKind.None || parameterVariance == VarianceKind.None {
                        VarianceKind.None
                    } else if variance == parameterVariance {
                        VarianceKind.Out
                    } else {
                        VarianceKind.In
                    }
                    if ParameterArgumentPreventsNullableInference(
                        declaredArgument,
                        actualArgument,
                        argumentPositions,
                        target,
                        composedVariance
                    ) {
                        return true
                    }
                }
                return false
            }

            private func MergeCallableSlotPositions(
                slotPattern ITypeSymbol,
                slotActual ITypeSymbol?,
                slotPositions ObliviousPositionSet?,
                slotVariance VarianceKind,
                bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet],
                boundParameters HashSet[ITypeParameterSymbol]
            ) {
                let mentioned = HashSet[ITypeParameterSymbol](SymbolEqualityComparer.Default)
                CollectMentionedTypeParameters(slotPattern, mentioned)
                if mentioned.Count == 0 {
                    return
                }
                let slotBindings = TypeParameterMap()
                if slotPositions != nil {
                    Unify(slotPattern, slotActual, slotPositions, slotBindings)
                }
                for typeParameter in mentioned {
                    let incoming = if slotBindings.TryGetValue(typeParameter, out var found) {
                        found
                    } else {
                        ObliviousPositionSet()
                    }
                    let covariantTopLevel = slotVariance == VarianceKind.Out && SymbolEqualityComparer.Default.Equals(
                        slotPattern,
                        typeParameter
                    ) &&
                        slotActual?.IsReferenceType == true
                    if boundParameters.Add(typeParameter) {
                        let copy = ObliviousPositionSet()
                        copy.UnionWith(incoming)
                        bindings[typeParameter] = copy
                    } else if bindings.TryGetValue(typeParameter, out var existing) {
                        let keepTopNullable = covariantTopLevel && existing.Nullable.Contains("")
                        let keepTopPlatform = covariantTopLevel && existing.Platform.Contains("")
                        existing.Nullable.IntersectWith(incoming.Nullable)
                        existing.Platform.IntersectWith(incoming.Platform)
                        if keepTopNullable {
                            existing.Nullable.Add("")
                        }
                        if keepTopPlatform {
                            existing.Platform.Add("")
                        }
                    }
                }
            }

            private func CollectMentionedTypeParameters(type ITypeSymbol?, result HashSet[ITypeParameterSymbol]) {
                if type == nil {
                    return
                }
                if type is ITypeParameterSymbol typeParameter {
                    result.Add(typeParameter)
                    return
                }
                let arguments = PositionArguments(type)
                if arguments == nil {
                    return
                }
                for argument in arguments {
                    CollectMentionedTypeParameters(argument, result)
                }
            }

            private func BindCallableTypeParameters(
                patternType ITypeSymbol?,
                actualType ITypeSymbol?,
                variance VarianceKind,
                bindings Dictionary[ITypeParameterSymbol, ITypeSymbol],
                compilation Compilation
            ) {
                if patternType == nil || actualType == nil {
                    return
                }
                if patternType is ITypeParameterSymbol typeParameter {
                    let boundActual = ToCallableBoundType(actualType, variance, compilation)
                    if bindings.TryGetValue(typeParameter, out var existing) {
                        bindings[typeParameter] = ReconcileCallableBoundType(existing, boundActual, compilation)
                    } else {
                        bindings[typeParameter] = boundActual
                    }
                    return
                }
                if patternType is IArrayTypeSymbol patternArray && actualType is IArrayTypeSymbol actualArray {
                    BindCallableTypeParameters(
                        patternArray.ElementType,
                        actualArray.ElementType,
                        VarianceKind.None,
                        bindings,
                        compilation
                    )
                    return
                }
                if patternType is INamedTypeSymbol patternNamed && FlatTypeArguments(patternNamed).Count > 0 {
                    var effectivePattern INamedTypeSymbol = patternNamed
                    var matchingActual INamedTypeSymbol? = FindMatchingNamedTypeInHierarchy(
                        actualType,
                        patternNamed.OriginalDefinition
                    )
                    if matchingActual == nil && actualType is INamedTypeSymbol actualNamed && FlatTypeArguments(
                        actualNamed
                    ).Count > 0 &&
                        FindMatchingNamedTypeInHierarchy(
                        patternNamed,
                        actualNamed.OriginalDefinition
                    ) is {} matchedPattern {
                        effectivePattern = matchedPattern
                        matchingActual = actualNamed
                    }
                    if matchingActual != nil {
                        let patternArgs = FlatTypeArguments(effectivePattern)
                        let actualArgs = FlatTypeArguments(matchingActual)
                        let containingOffset = if effectivePattern.ContainingType != nil {
                            FlatTypeArguments(effectivePattern.ContainingType).Count
                        } else {
                            0
                        }
                        for var i = 0; i < patternArgs.Count && i < actualArgs.Count; i++ {
                            let parameterVariance = if i < containingOffset {
                                VarianceKind.None
                            } else if effectivePattern.IsTupleType {
                                VarianceKind.Out
                            } else {
                                effectivePattern.TypeParameters[i - containingOffset].Variance
                            }
                            let composedVariance = if variance == VarianceKind.None ||
                                parameterVariance == VarianceKind.None {
                                VarianceKind.None
                            } else if variance == parameterVariance {
                                VarianceKind.Out
                            } else {
                                VarianceKind.In
                            }
                            BindCallableTypeParameters(
                                patternArgs[i],
                                actualArgs[i],
                                composedVariance,
                                bindings,
                                compilation
                            )
                        }
                    }
                }
            }

            private func ToCallableBoundType(
                actualType ITypeSymbol,
                variance VarianceKind,
                compilation Compilation
            ) ITypeSymbol {
                var result = actualType
                if result is IArrayTypeSymbol arrayType {
                    let element = ToCallableBoundType(arrayType.ElementType, VarianceKind.None, compilation)
                    result = compilation.CreateArrayTypeSymbol(element, arrayType.Rank).WithNullableAnnotation(
                        arrayType.NullableAnnotation
                    )
                } else if result is INamedTypeSymbol{IsGenericType: true} namedType &&
                    namedType.TypeArguments.Length == namedType.TypeParameters.Length {
                    let rebuiltContaining = if namedType.ContainingType != nil {
                        ToCallableBoundType(
                            namedType.ContainingType,
                            VarianceKind.None,
                            compilation
                        ) as INamedTypeSymbol
                    } else {
                        default(INamedTypeSymbol?)
                    }
                    let typeArguments = List[ITypeSymbol](namedType.TypeArguments.Length)
                    for var i = 0; i < namedType.TypeArguments.Length; i++ {
                        let parameterVariance = if namedType.IsTupleType {
                            VarianceKind.Out
                        } else {
                            namedType.TypeParameters[i].Variance
                        }
                        let composedVariance = if variance == VarianceKind.None ||
                            parameterVariance == VarianceKind.None {
                            VarianceKind.None
                        } else if variance == parameterVariance {
                            VarianceKind.Out
                        } else {
                            VarianceKind.In
                        }
                        typeArguments.Add(
                            ToCallableBoundType(namedType.TypeArguments[i], composedVariance, compilation)
                        )
                    }
                    result = ConstructNamedTypeWithContaining(
                        namedType,
                        rebuiltContaining,
                        typeArguments,
                        namedType.NullableAnnotation
                    )
                }
                return if variance == VarianceKind.Out && result.IsReferenceType {
                    result.WithNullableAnnotation(Microsoft.CodeAnalysis.NullableAnnotation.Annotated)
                } else {
                    result
                }
            }

            private func ReconcileCallableBoundType(
                existing ITypeSymbol,
                candidate ITypeSymbol,
                compilation Compilation
            ) ITypeSymbol {
                let reconciledAnnotation = if existing.NullableAnnotation != Microsoft
                    .CodeAnalysis
                    .NullableAnnotation
                    .Annotated {
                    existing.NullableAnnotation
                } else {
                    candidate.NullableAnnotation
                }
                if existing is IArrayTypeSymbol existingArray &&
                    candidate is IArrayTypeSymbol candidateArray &&
                    existingArray.Rank == candidateArray.Rank {
                    let reconciledElement = ReconcileCallableBoundType(
                        existingArray.ElementType,
                        candidateArray.ElementType,
                        compilation
                    )
                    return compilation.CreateArrayTypeSymbol(reconciledElement, existingArray.Rank)
                        .WithNullableAnnotation(reconciledAnnotation)
                }
                if existing is INamedTypeSymbol{IsGenericType: true} existingNamed &&
                    candidate is INamedTypeSymbol{IsGenericType: true} candidateNamed &&
                    SymbolEqualityComparer.Default.Equals(
                    existingNamed.OriginalDefinition,
                    candidateNamed.OriginalDefinition
                ) &&
                    existingNamed.TypeArguments.Length == candidateNamed.TypeArguments.Length {
                    let rebuiltContaining = if existingNamed.ContainingType != nil &&
                        candidateNamed.ContainingType != nil {
                        ReconcileCallableBoundType(
                            existingNamed.ContainingType,
                            candidateNamed.ContainingType,
                            compilation
                        ) as INamedTypeSymbol
                    } else {
                        existingNamed.ContainingType
                    }
                    let typeArguments = List[ITypeSymbol](existingNamed.TypeArguments.Length)
                    for var i = 0; i < existingNamed.TypeArguments.Length; i++ {
                        typeArguments.Add(
                            ReconcileCallableBoundType(
                                existingNamed.TypeArguments[i],
                                candidateNamed.TypeArguments[i],
                                compilation
                            )
                        )
                    }
                    return ConstructNamedTypeWithContaining(
                        existingNamed,
                        rebuiltContaining,
                        typeArguments,
                        reconciledAnnotation
                    )
                }
                return existing.WithNullableAnnotation(reconciledAnnotation)
            }

            private func ConstructNamedTypeWithContaining(
                template INamedTypeSymbol,
                rebuiltContaining INamedTypeSymbol?,
                typeArguments List[ITypeSymbol],
                annotation Microsoft.CodeAnalysis.NullableAnnotation
            ) ITypeSymbol {
                var definition INamedTypeSymbol = template.ConstructedFrom
                if rebuiltContaining != nil && !SymbolEqualityComparer.IncludeNullability.Equals(
                    rebuiltContaining,
                    template.ContainingType
                ) &&
                    rebuiltContaining.GetTypeMembers(template.Name, template.Arity)
                    .FirstOrDefault() is {} nestedDefinition {
                    definition = nestedDefinition
                }
                let constructed INamedTypeSymbol = if typeArguments.Count > 0 {
                    definition.Construct(typeArguments.ToArray())
                } else {
                    definition
                }
                return constructed.WithNullableAnnotation(annotation)
            }

            private func FindMatchingNamedTypeInHierarchy(
                actualType ITypeSymbol?,
                targetDefinition INamedTypeSymbol,
                visitedTypeParameters HashSet[ITypeParameterSymbol]? = nil
            ) INamedTypeSymbol? {
                switch actualType {
                    case actualNamed is INamedTypeSymbol {
                        return ReceiverTypeHierarchy(actualNamed).FirstOrDefault(
                            (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                                candidate.OriginalDefinition,
                                targetDefinition
                            )
                        )
                    }
                    case actualArray is IArrayTypeSymbol {
                        return actualArray.AllInterfaces.FirstOrDefault(
                            (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                                candidate.OriginalDefinition,
                                targetDefinition
                            )
                        )
                    }
                    case actualTypeParameter is ITypeParameterSymbol {
                        let visited = visitedTypeParameters ??
                            HashSet[ITypeParameterSymbol](SymbolEqualityComparer.Default)
                        if !visited.Add(actualTypeParameter) {
                            return nil
                        }
                        for constraintType in actualTypeParameter.ConstraintTypes {
                            if FindMatchingNamedTypeInHierarchy(
                                constraintType,
                                targetDefinition,
                                visited
                            ) is {} matched {
                                return matched
                            }
                        }
                        return nil
                    }
                    default {
                        return nil
                    }
                }
            }

            private func MentionsTypeParameterOnlyInvariantly(
                type ITypeSymbol,
                typeParameter ITypeParameterSymbol
            ) bool {
                switch type {
                    case INamedTypeSymbol{IsGenericType: true} named {
                        // A nested type also carries its containing types' type
                        // parameters, which no variance annotation covers.
                        if MentionsTypeParameter(named.ContainingType, typeParameter) {
                            return false
                        }
                        for var i = 0; i < named.TypeArguments.Length; i++ {
                            let argument = named.TypeArguments[i]
                            if !MentionsTypeParameter(argument, typeParameter) {
                                continue
                            }
                            if named.TypeParameters[i].Variance != VarianceKind.None ||
                                (
                                !(argument is ITypeParameterSymbol) &&
                                    !MentionsTypeParameterOnlyInvariantly(argument, typeParameter)
                            ) {
                                return false
                            }
                        }
                        return true
                    }
                    default {
                        return !MentionsTypeParameter(type, typeParameter)
                    }
                }
            }

            // Issue #3886: whether <paramref name="symbol"/> is a parameter that
            // `TranslateParameter` emits as an ADR-0173 variadic carrier (`...T` /
            // `...List[T]`). Kept in lockstep with the `variadic` local there: only
            // a genuine `params T[]` or a SUPPORTED params collection becomes a
            // carrier — an unsupported shape (e.g. `params HashSet<T>`) gaps and
            // keeps ordinary-parameter promotion.
            private func IsVariadicCarrierParameter(symbol ISymbol?) bool -> symbol is IParameterSymbol{
                IsParams: true
            } parameter &&
                (parameter.Type is IArrayTypeSymbol || IsSupportedParamsCollectionType(parameter.Type))

            private func HasAutoGeneratedHeader(
                tree SyntaxTree?
            ) bool -> ObliviousNullabilityAnalyzer.HasAutoGeneratedHeader(tree)

            // `x is null` / `x is not null` constant pattern (the C# pattern form of a
            // null comparison, which the translator lowers to `== nil` / `!= nil`).
            private func IsNullConstantPattern(pattern PatternSyntax) bool {
                var pattern = pattern
                if pattern is UnaryPatternSyntax unary && unary.IsKind(SyntaxKind.NotPattern) {
                    pattern = unary.Pattern
                }
                return pattern is ConstantPatternSyntax constant && IsNullLiteral(constant.Expression)
            }

            private func IsNullLiteral(
                expression ExpressionSyntax?
            ) bool -> expression is LiteralExpressionSyntax literal &&
                literal.IsKind(SyntaxKind.NullLiteralExpression)

            // `null`, parenthesized null, or either form under C# null suppression.
            private func IsNullOrSuppressedNull(expression ExpressionSyntax?) bool -> switch expression {
                case parenthesized is ParenthesizedExpressionSyntax: IsNullOrSuppressedNull(parenthesized.Expression)
                case suppress is PostfixUnaryExpressionSyntax when suppress.IsKind(
                    SyntaxKind.SuppressNullableWarningExpression
                ): IsNullOrSuppressedNull(suppress.Operand)
                default: IsNullLiteral(expression)
            }

            private func IsTaskReferenceEnvelope(type ITypeSymbol?) bool {
                if type is not INamedTypeSymbol named || !named.IsReferenceType {
                    return false
                }
                return named.ContainingNamespace?.ToDisplayString() == "System.Threading.Tasks" &&
                    named.OriginalDefinition.Name == "Task" &&
                    (!named.IsGenericType || named.TypeArguments.Length == 1)
            }

            private func HasPotentialInheritedContract(symbol ISymbol) bool -> switch symbol {
                case method is IMethodSymbol: method.IsOverride ||
                    method.ExplicitInterfaceImplementations.Length > 0 ||
                    (method.ContainingType != nil && !method.ContainingType.AllInterfaces.IsDefaultOrEmpty)
                case property is IPropertySymbol: property.IsOverride ||
                    property.ExplicitInterfaceImplementations.Length > 0 ||
                    (property.ContainingType != nil && !property.ContainingType.AllInterfaces.IsDefaultOrEmpty)
                default: false
            }

            private func EnumerateDirectInheritedContracts(symbol ISymbol) sequence[ISymbol] {
                switch symbol {
                    case method is IMethodSymbol {
                        if method.OverriddenMethod != nil {
                            yield method.OverriddenMethod!!
                        }
                        for explicitImpl in method.ExplicitInterfaceImplementations {
                            yield explicitImpl
                        }
                        if method.ContainingType is {} containing {
                            for iface in containing.AllInterfaces {
                                for candidate in iface.GetMembers(method.Name).OfType[IMethodSymbol]() {
                                    if SymbolEqualityComparer.Default.Equals(
                                        containing.FindImplementationForInterfaceMember(candidate),
                                        method
                                    ) {
                                        yield candidate
                                    }
                                }
                            }
                        }
                    }
                    case property is IPropertySymbol {
                        if property.OverriddenProperty != nil {
                            yield property.OverriddenProperty!!
                        }
                        for explicitImpl in property.ExplicitInterfaceImplementations {
                            yield explicitImpl
                        }
                        if property.ContainingType is {} containing {
                            for iface in containing.AllInterfaces {
                                for candidate in iface.GetMembers(property.Name).OfType[IPropertySymbol]() {
                                    if SymbolEqualityComparer.Default.Equals(
                                        containing.FindImplementationForInterfaceMember(candidate),
                                        property
                                    ) {
                                        yield candidate
                                    }
                                }
                            }
                        }
                    }
                }
            }

            private func CarriesDirectMaybeNullContract(symbol ISymbol?) bool {
                if symbol == nil {
                    return false
                }
                let IsMaybeNull = (attribute AttributeData) ->
                attribute.AttributeClass?.ToDisplayString() == "System.Diagnostics.CodeAnalysis.MaybeNullAttribute"
                switch symbol {
                    case method is IMethodSymbol {
                        return method.GetReturnTypeAttributes().Any(IsMaybeNull) ||
                            (
                            method.PartialDefinitionPart != nil &&
                                method.PartialDefinitionPart!!.GetReturnTypeAttributes().Any(IsMaybeNull)
                        ) ||
                            (
                            method.PartialImplementationPart != nil &&
                                method.PartialImplementationPart!!.GetReturnTypeAttributes().Any(IsMaybeNull)
                        )
                    }
                    case property is IPropertySymbol {
                        return property.GetAttributes().Any(IsMaybeNull) ||
                            (property.GetMethod != nil && CarriesDirectMaybeNullContract(property.GetMethod)) ||
                            (
                            property.PartialDefinitionPart != nil && property.PartialDefinitionPart!!.GetAttributes()
                                .Any(IsMaybeNull)
                        ) ||
                            (
                            property.PartialImplementationPart != nil &&
                                property.PartialImplementationPart!!.GetAttributes().Any(IsMaybeNull)
                        )
                    }
                    default {
                        return false
                    }
                }
            }

            private func EnumerateOwnReturnExpressions(arrow ExpressionSyntax?, body BlockSyntax?) sequence[
                ExpressionSyntax
            ] {
                if arrow != nil {
                    yield arrow
                }
                if body == nil {
                    yield break
                }
                for candidate in body.DescendantNodes(
                    (child SyntaxNode) -> child is not AnonymousFunctionExpressionSyntax and
                        not LocalFunctionStatementSyntax
                ) {
                    if candidate is ReturnStatementSyntax{Expression: {} returned} {
                        yield returned
                    }
                }
            }

            private func EnumerateOwnPropertyReturnExpressions(
                arrow ExpressionSyntax?,
                accessors AccessorListSyntax?,
                initializer EqualsValueClauseSyntax?
            ) sequence[ExpressionSyntax] {
                if arrow != nil {
                    yield arrow
                }
                if initializer != nil {
                    yield initializer.Value
                }
                if accessors == nil {
                    yield break
                }
                for accessor in accessors.Accessors {
                    if accessor.IsKind(SyntaxKind.GetAccessorDeclaration) {
                        for returned in EnumerateOwnReturnExpressions(
                            accessor.ExpressionBody?.Expression,
                            accessor.Body
                        ) {
                            yield returned
                        }
                    }
                }
            }

            private func FormatContractSymbolName(symbol ISymbol) string {
                let typeName = symbol.ContainingType?.ToDisplayString(SymbolDisplayFormat.CSharpErrorMessageFormat)
                let memberName = if symbol is IPropertySymbol{IsIndexer: true} {
                    "this[]"
                } else {
                    symbol.Name
                }
                return if string.IsNullOrEmpty(typeName) {
                    memberName
                } else {
                    "$typeName.$memberName"
                }
            }

            private func IsSuppressedNullableSyntax(syntax SyntaxNode?) bool {
                var current = syntax
                while current is ParenthesizedExpressionSyntax || current is CheckedExpressionSyntax {
                    current = if current is ParenthesizedExpressionSyntax parenthesized {
                        parenthesized.Expression
                    } else {
                        (cast[CheckedExpressionSyntax](current)).Expression
                    }
                }
                return current is PostfixUnaryExpressionSyntax suppress && suppress.IsKind(
                    SyntaxKind.SuppressNullableWarningExpression
                )
            }

            private func EnumeratePropertyParts(property IPropertySymbol) sequence[IPropertySymbol] {
                yield property
                if property.PartialDefinitionPart is {} definition && !SymbolEqualityComparer.Default.Equals(
                    definition,
                    property
                ) {
                    yield definition
                }
                if property.PartialImplementationPart is {} implementation && !SymbolEqualityComparer.Default.Equals(
                    implementation,
                    property
                ) {
                    yield implementation
                }
            }

            private func EnumerateMethodParts(method IMethodSymbol) sequence[IMethodSymbol] {
                yield method
                if method.PartialDefinitionPart is {} definition && !SymbolEqualityComparer.Default.Equals(
                    definition,
                    method
                ) {
                    yield definition
                }
                if method.PartialImplementationPart is {} implementation && !SymbolEqualityComparer.Default.Equals(
                    implementation,
                    method
                ) {
                    yield implementation
                }
            }

            // A `var` declarator, `var` pattern, or `var` declaration expression infers its type,
            // so its origin and writes decide its nullability rather than the inferred annotation.
            private func IsInferredVarLocal(symbol ISymbol) bool -> symbol is ILocalSymbol &&
                symbol.DeclaringSyntaxReferences.Any(
                (reference SyntaxReference) -> reference.GetSyntax() is VariableDeclaratorSyntax{
                    Parent: VariableDeclarationSyntax{Type: {IsVar: true}}
                } ||
                    (
                    reference.GetSyntax() is SingleVariableDesignationSyntax designation &&
                        designation
                        .Ancestors()
                        .TakeWhile(
                        (a SyntaxNode) -> a is VariableDesignationSyntax or
                            VarPatternSyntax or
                            DeclarationExpressionSyntax
                    )
                        .Any(
                        (a SyntaxNode) -> a is VarPatternSyntax || a is DeclarationExpressionSyntax{Type: {IsVar: true}}
                    )
                )
            )

            private func IsDefinitelyNullOperation(operation IOperation?) bool {
                var current = operation
                while true {
                    switch current {
                        case conversion is IConversionOperation when conversion.OperatorMethod == nil &&
                            !conversion.IsTryCast {
                            current = conversion.Operand
                        }
                        case assignment is ISimpleAssignmentOperation {
                            current = assignment.Value
                        }
                        default {
                            return switch current {
                                case literal is ILiteralOperation: literal.ConstantValue.HasValue &&
                                    literal.ConstantValue.Value == nil
                                case defaultValue is IDefaultValueOperation: defaultValue.Type == nil ||
                                    defaultValue.Type?.IsReferenceType == true ||
                                    IsNullableValueType(defaultValue.Type)
                                case creation is IObjectCreationOperation: IsNullableValueType(creation.Type) &&
                                    creation.Arguments.Length == 0
                                case conditional is IConditionalOperation: IsDefinitelyNullOperation(
                                    conditional.WhenTrue
                                ) &&
                                    IsDefinitelyNullOperation(conditional.WhenFalse)
                                default: false
                            }
                        }
                    }
                }
            }

            private func IsInheritedContractReportingPart(type INamedTypeSymbol, node TypeDeclarationSyntax) bool {
                if type.DeclaringSyntaxReferences.Length <= 1 {
                    return true
                }
                var chosen SyntaxNode? = nil
                for reference in type.DeclaringSyntaxReferences {
                    let syntax = reference.GetSyntax()
                    if syntax is TypeDeclarationSyntax{BaseList: not nil} {
                        chosen = syntax
                        break
                    }
                }
                chosen ??= type.DeclaringSyntaxReferences[0].GetSyntax()
                return chosen.SyntaxTree == node.SyntaxTree && chosen.Span == node.Span
            }

            private func IsSynthesizedParameterBackedProperty(symbol ISymbol) bool ->
            symbol is IPropertySymbol property &&
                !property.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
                property.DeclaringSyntaxReferences.All(
                (reference SyntaxReference) -> reference.GetSyntax() is ParameterSyntax
            )

            private func IsNullableHasValueGuardDominatedRead(expression ExpressionSyntax, model SemanticModel) bool {
                var stripped ExpressionSyntax = expression
                while stripped is ParenthesizedExpressionSyntax paren {
                    stripped = paren.Expression
                }
                if stripped is not IdentifierNameSyntax {
                    return false
                }
                let symbol = model.GetSymbolInfo(stripped).Symbol
                if symbol is not ILocalSymbol && symbol is not IParameterSymbol {
                    return false
                }
                if !IsNullableValueType(ObliviousNullabilityAnalyzer.SymbolDeclaredType(symbol)) {
                    return false
                }
                let Descend = (node SyntaxNode) ->
                !(node is LocalFunctionStatementSyntax || node is AnonymousFunctionExpressionSyntax)
                let Writes = (node SyntaxNode) -> CSharpToGSharpTranslator.SyntaxNodeWritesSymbol(node, symbol, model)
                let declaration SyntaxNode? = symbol?.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
                let declScope SyntaxNode? = declaration?.Ancestors().FirstOrDefault(
                    (node SyntaxNode) -> node is AccessorDeclarationSyntax ||
                        node is BaseMethodDeclarationSyntax ||
                        node is LocalFunctionStatementSyntax ||
                        node is AnonymousFunctionExpressionSyntax ||
                        node is CompilationUnitSyntax
                )
                let useScope SyntaxNode? = stripped.Ancestors().FirstOrDefault(
                    (node SyntaxNode) -> node is AccessorDeclarationSyntax ||
                        node is BaseMethodDeclarationSyntax ||
                        node is LocalFunctionStatementSyntax ||
                        node is AnonymousFunctionExpressionSyntax ||
                        node is CompilationUnitSyntax
                )
                if declScope == nil ||
                    useScope == nil ||
                    useScope
                    .DescendantNodes((node SyntaxNode) -> object.ReferenceEquals(node, useScope) || Descend(node))
                    .OfType[GotoStatementSyntax]()
                    .Any() {
                    return false
                }
                if !object.ReferenceEquals(declScope, useScope) && declScope.DescendantNodes().Any(
                    (node SyntaxNode) -> !useScope.Span.Contains(node.Span) && Writes(node)
                ) {
                    return false
                }
                // Match canonical `GuardValueRemainsUnchanged`: reject writable captures
                // and escaped/mutating ref-or-out uses anywhere in the declaring scope.
                if declScope.DescendantNodes().Any(
                    (node SyntaxNode) -> (
                        (node is RefExpressionSyntax || node is ArgumentSyntax || node is InvocationExpressionSyntax) &&
                            Writes(node)
                    ) ||
                        (
                        (node is LocalFunctionStatementSyntax || node is AnonymousFunctionExpressionSyntax) &&
                            node.DescendantNodes().Any(Writes)
                    )
                ) {
                    return false
                }
                let HasValueCondition = func (condition ExpressionSyntax, whenTrueHasValue bool) ExpressionSyntax? {
                    var stack = Stack[(Expr ExpressionSyntax, ExpectTrue bool)]()
                    stack.Push((condition, whenTrueHasValue))
                    while stack.Count != 0 {
                        let (raw, expectTrue) = stack.Pop()
                        var current = raw
                        while current is ParenthesizedExpressionSyntax paren {
                            current = paren.Expression
                        }
                        if current is PrefixUnaryExpressionSyntax unary && unary.IsKind(
                            SyntaxKind.LogicalNotExpression
                        ) {
                            stack.Push((unary.Operand, !expectTrue))
                            continue
                        }
                        if expectTrue && current is BinaryExpressionSyntax bin && bin.IsKind(
                            SyntaxKind.LogicalAndExpression
                        ) {
                            stack.Push((bin.Right, true))
                            stack.Push((bin.Left, true))
                            continue
                        }
                        if !expectTrue && current is BinaryExpressionSyntax binOr && binOr.IsKind(
                            SyntaxKind.LogicalOrExpression
                        ) {
                            stack.Push((binOr.Right, false))
                            stack.Push((binOr.Left, false))
                            continue
                        }
                        if expectTrue && current is MemberAccessExpressionSyntax access && access.IsKind(
                            SyntaxKind.SimpleMemberAccessExpression
                        ) &&
                            access.Name.Identifier.ValueText == "HasValue" {
                            var recv = access.Expression
                            while recv is ParenthesizedExpressionSyntax parenRecv {
                                recv = parenRecv.Expression
                            }
                            if recv is IdentifierNameSyntax && SymbolEqualityComparer.Default.Equals(
                                model.GetSymbolInfo(recv).Symbol,
                                symbol
                            ) {
                                return access
                            }
                        }
                    }
                    return nil
                }
                let GuardRemainsUnchanged = (
                    condition ExpressionSyntax,
                    matchedTest ExpressionSyntax,
                    region SyntaxNode
                ) -> {
                    let testEnd = matchedTest.Span.End
                    if condition.DescendantNodesAndSelf(Descend).Any(
                        (candidate SyntaxNode) -> candidate.SpanStart >= testEnd && Writes(candidate)
                    ) {
                        return false
                    }
                    if region.DescendantNodesAndSelf(Descend).Any(
                        (candidate SyntaxNode) -> candidate.SpanStart >= testEnd &&
                            candidate.SpanStart < stripped.SpanStart &&
                            Writes(candidate)
                    ) {
                        return false
                    }
                    for var loopNode SyntaxNode? = stripped.Parent; loopNode != nil && !object.ReferenceEquals(
                        loopNode,
                        region
                    );
                        loopNode = loopNode
                        ?.Parent {
                        if loopNode is ForStatementSyntax ||
                            loopNode is ForEachStatementSyntax ||
                            loopNode is WhileStatementSyntax ||
                            loopNode is DoStatementSyntax {
                            if loopNode.DescendantNodes(Descend).Any(Writes) {
                                return false
                            }
                        }
                    }
                    return true
                }
                let AlwaysExits = (stmt StatementSyntax) -> switch stmt {
                    case ReturnStatementSyntax: true
                    case ThrowStatementSyntax: true
                    case BreakStatementSyntax: true
                    case ContinueStatementSyntax: true
                    case block is BlockSyntax when block.Statements.Count > 0: block.Statements[^1] is
                    ReturnStatementSyntax or ThrowStatementSyntax or BreakStatementSyntax or ContinueStatementSyntax
                    default: false
                }
                for var node SyntaxNode? = stripped; node != nil; node = node?.Parent {
                    if !object.ReferenceEquals(node, stripped) &&
                        (
                        node is LocalFunctionStatementSyntax ||
                            node is AnonymousFunctionExpressionSyntax ||
                            node is BaseMethodDeclarationSyntax ||
                            node is AccessorDeclarationSyntax
                    ) {
                        break
                    }
                    switch node.Parent {
                        case ifStmt is IfStatementSyntax when node == ifStmt.Statement &&
                            HasValueCondition(ifStmt.Condition, true) is {} matched &&
                            GuardRemainsUnchanged(ifStmt.Condition, matched, ifStmt.Statement) {
                            return true
                        }
                        case elseClause is ElseClauseSyntax when elseClause.Parent is IfStatementSyntax elseIf &&
                            node == elseClause.Statement &&
                            HasValueCondition(elseIf.Condition, false) is {} matched &&
                            GuardRemainsUnchanged(elseIf.Condition, matched, elseClause.Statement) {
                            return true
                        }
                        case cond is ConditionalExpressionSyntax when node == cond.WhenTrue &&
                            HasValueCondition(cond.Condition, true) is {} matched &&
                            GuardRemainsUnchanged(cond.Condition, matched, cond.WhenTrue) {
                            return true
                        }
                        case cond is ConditionalExpressionSyntax when node == cond.WhenFalse &&
                            HasValueCondition(cond.Condition, false) is {} matched &&
                            GuardRemainsUnchanged(cond.Condition, matched, cond.WhenFalse) {
                            return true
                        }
                        case bin is BinaryExpressionSyntax when node == bin.Right &&
                            (
                            bin.IsKind(SyntaxKind.LogicalAndExpression) || bin.IsKind(SyntaxKind.LogicalOrExpression)
                        ) &&
                            HasValueCondition(bin.Left, bin.IsKind(SyntaxKind.LogicalAndExpression)) is {} matched &&
                            GuardRemainsUnchanged(bin.Left, matched, bin.Right) {
                            return true
                        }
                        case block is BlockSyntax when node is StatementSyntax stmt {
                            let idx = block.Statements.IndexOf(stmt)
                            for var i = idx - 1; i >= 0; i-- {
                                if block.Statements[i] is IfStatementSyntax prevIf &&
                                    prevIf.Else == nil &&
                                    AlwaysExits(prevIf.Statement) &&
                                    HasValueCondition(prevIf.Condition, false) is {} matched &&
                                    GuardRemainsUnchanged(prevIf.Condition, matched, block) {
                                    return true
                                }
                            }
                        }
                    }
                }
                return false
            }
        }

        private class EnvelopeImplContractKeyComparer : IEqualityComparer[(Impl ISymbol, Contract ISymbol)] {
            shared {
                let Instance EnvelopeImplContractKeyComparer = EnvelopeImplContractKeyComparer()
            }

            func Equals(x(Impl ISymbol, Contract ISymbol), y(Impl ISymbol, Contract ISymbol)) bool ->
            SymbolEqualityComparer.Default.Equals(x.Impl, y.Impl) && SymbolEqualityComparer.Default.Equals(
                x.Contract,
                y.Contract
            )

            func GetHashCode(obj(Impl ISymbol, Contract ISymbol)) int32 -> HashCode.Combine(
                SymbolEqualityComparer.Default.GetHashCode(obj.Impl),
                SymbolEqualityComparer.Default.GetHashCode(obj.Contract)
            )
        }

        private class EnvelopeQueryKeyComparer : IEqualityComparer[(Symbol ISymbol, ArrayElement bool)] {
            shared {
                let Instance EnvelopeQueryKeyComparer = EnvelopeQueryKeyComparer()
            }

            func Equals(x(Symbol ISymbol, ArrayElement bool), y(Symbol ISymbol, ArrayElement bool)) bool ->
            x.ArrayElement == y.ArrayElement && SymbolEqualityComparer.Default.Equals(x.Symbol, y.Symbol)

            func GetHashCode(obj(Symbol ISymbol, ArrayElement bool)) int32 -> HashCode.Combine(
                SymbolEqualityComparer.Default.GetHashCode(obj.Symbol),
                obj.ArrayElement
            )
        }

        private class EnvelopeScopeWriteIndex {
            let Initializers Dictionary[ISymbol, List[VariableDeclaratorSyntax]] = Dictionary[
                ISymbol,
                List[VariableDeclaratorSyntax]
            ](SymbolEqualityComparer.Default)
            let Assignments Dictionary[ISymbol, List[ExpressionSyntax]] = Dictionary[ISymbol, List[ExpressionSyntax]](
                SymbolEqualityComparer.Default
            )
            let ElementWrites Dictionary[ISymbol, List[ExpressionSyntax]] = Dictionary[ISymbol, List[ExpressionSyntax]](
                SymbolEqualityComparer.Default
            )
            let ByRefWrites HashSet[ISymbol] = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let ByRefArrayElementWrites HashSet[ISymbol] = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let RefAliases Dictionary[ISymbol, List[ISymbol]] = Dictionary[ISymbol, List[ISymbol]](
                SymbolEqualityComparer.Default
            )
            let ElementRefAliases Dictionary[ISymbol, List[ISymbol]] = Dictionary[ISymbol, List[ISymbol]](
                SymbolEqualityComparer.Default
            )
        }

        private class EnvelopeCompilationWriteIndex {
            let Writes Dictionary[
                ISymbol,
                List[(Assignment ExpressionSyntax, TargetSymbol ISymbol, Tree SyntaxTree)]
            ] = Dictionary[ISymbol, List[(Assignment ExpressionSyntax, TargetSymbol ISymbol, Tree SyntaxTree)]](
                SymbolEqualityComparer.Default
            )
            let ElementWrites Dictionary[ISymbol, List[(Assignment ExpressionSyntax, Tree SyntaxTree)]] =
            Dictionary[ISymbol, List[(Assignment ExpressionSyntax, Tree SyntaxTree)]](SymbolEqualityComparer.Default)
            let ArrayContentEscapes HashSet[ISymbol] = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let CapturedOrByRefArrayVariables HashSet[ISymbol] = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let ByRefFieldWrites HashSet[ISymbol] = HashSet[ISymbol](SymbolEqualityComparer.Default)
            // Object creations with an object initializer, by the created type.
            let ObjectInitializers Dictionary[ISymbol, List[(Creation SyntaxNode, Tree SyntaxTree)]] = Dictionary[
                ISymbol,
                List[(Creation SyntaxNode, Tree SyntaxTree)]
            ](SymbolEqualityComparer.Default)
            // Source types of the compilation by each base type and interface that they derive from.
            let DerivedSourceTypes Dictionary[ISymbol, List[INamedTypeSymbol]] = Dictionary[
                ISymbol,
                List[INamedTypeSymbol]
            ](SymbolEqualityComparer.Default)
        }

        private class EnvelopeQueryState {
            let ActiveDepth Dictionary[(Symbol ISymbol, ArrayElement bool), int32] = Dictionary[
                (Symbol ISymbol, ArrayElement bool),
                int32
            ](EnvelopeQueryKeyComparer.Instance)
            let Completed Dictionary[(Symbol ISymbol, ArrayElement bool), bool] = Dictionary[
                (Symbol ISymbol, ArrayElement bool),
                bool
            ](EnvelopeQueryKeyComparer.Instance)
            let ScopeIndices Dictionary[SyntaxNode, EnvelopeScopeWriteIndex] = Dictionary[
                SyntaxNode,
                EnvelopeScopeWriteIndex
            ]()
            let ResolvedArrayStorageOwners Dictionary[ISymbol, ISymbol?] = Dictionary[ISymbol, ISymbol?](
                SymbolEqualityComparer.Default
            )
            let VerifiedBackingSetters Dictionary[ISymbol, bool] = Dictionary[ISymbol, bool](
                SymbolEqualityComparer.Default
            )
            let CheckingBackingSetters HashSet[ISymbol] = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let ReturnedValueFormals Dictionary[ISymbol, HashSet[int32]] = Dictionary[ISymbol, HashSet[int32]](
                SymbolEqualityComparer.Default
            )
            let ActiveCallSummaries HashSet[ISymbol] = HashSet[ISymbol](SymbolEqualityComparer.Default)
            var CompilationIndex EnvelopeCompilationWriteIndex? = nil
            var CutoffDepth int32 = int32.MaxValue
        }

        // Issue #5964: diagnose a downstream task-envelope return that requires
        // nullability against an independently emitted non-nullable producer
        // source contract.
        private func ReportUnsupportedCrossProjectMethodReturnEnvelope(
            symbol IMethodSymbol?,
            node MethodDeclarationSyntax,
            signatureFactsNode MethodDeclarationSyntax,
            emittedType GTypeReference?
        ) {
            if symbol == nil || symbol.ReturnsVoid || symbol.IsAsync {
                return
            }
            if IsIteratorBody(signatureFactsNode, this.context.Compilation) {
                return
            }
            let bodyNode = if node.Body != nil || node.ExpressionBody != nil {
                node
            } else {
                signatureFactsNode
            }
            this.ReportUnsupportedCrossProjectReturnEnvelope(
                symbol,
                node,
                EnumerateOwnReturnExpressions(bodyNode.ExpressionBody?.Expression, bodyNode.Body),
                emittedType,
                isProperty: false
            )
        }

        private func ReportUnsupportedCrossProjectPropertyReturnEnvelope(
            symbol IPropertySymbol?,
            node PropertyDeclarationSyntax,
            emittedType GTypeReference?
        ) {
            if symbol == nil || symbol.IsPartialDefinition || symbol.GetMethod == nil {
                return
            }
            this.ReportUnsupportedCrossProjectReturnEnvelope(
                symbol,
                node,
                EnumerateOwnPropertyReturnExpressions(
                    node.ExpressionBody?.Expression,
                    node.AccessorList,
                    node.Initializer
                ),
                emittedType,
                isProperty: true
            )
        }

        private func ReportUnsupportedCrossProjectIndexerReturnEnvelope(
            symbol IPropertySymbol?,
            node IndexerDeclarationSyntax,
            emittedType GTypeReference?
        ) {
            if symbol == nil || symbol.IsPartialDefinition || symbol.GetMethod == nil {
                return
            }
            this.ReportUnsupportedCrossProjectReturnEnvelope(
                symbol,
                node,
                EnumerateOwnPropertyReturnExpressions(node.ExpressionBody?.Expression, node.AccessorList, nil),
                emittedType,
                isProperty: true
            )
        }

        private func ReportUnsupportedCrossProjectReturnEnvelope(
            symbol ISymbol,
            node SyntaxNode,
            returnExpressions IEnumerable[ExpressionSyntax],
            emittedType GTypeReference?,
            isProperty bool
        ) {
            let declaredType = ObliviousNullabilityAnalyzer.SymbolDeclaredType(symbol)
            let originalDeclaredType = ObliviousNullabilityAnalyzer.SymbolDeclaredType(symbol.OriginalDefinition)
            if !IsTaskReferenceEnvelope(declaredType) || !IsTaskReferenceEnvelope(originalDeclaredType) {
                return
            }
            if !HasPotentialInheritedContract(symbol) {
                return
            }
            let blockingContracts = this.CollectBlockingCrossProjectReturnContracts(symbol)
            if blockingContracts.Count == 0 {
                return
            }
            if !this.ConsumerMemberRequiresNullableEnvelope(symbol, returnExpressions, emittedType) {
                return
            }
            this.ReportBlockingCrossProjectReturnContract(node, symbol, blockingContracts, isProperty)
        }

        // Issue #5964: catch cross-project interface contracts satisfied by an
        // inherited base-class member (e.g. `class Value : Parent, Library.I {}`),
        // a re-implemented interface whose binding changed from the base type, or
        // a synthesized primary-constructor record property (`record Value(Task<int>? Current) : Library.I`)
        // that has only a `ParameterSyntax` and no `PropertyDeclarationSyntax`.
        private func ReportUnsupportedCrossProjectInheritedImplementations(
            type INamedTypeSymbol?,
            node TypeDeclarationSyntax
        ) {
            if type == nil ||
                (type.TypeKind != TypeKind.Class && type.TypeKind != TypeKind.Struct) ||
                type.AllInterfaces.IsDefaultOrEmpty ||
                (this.preservePartialParts && !IsInheritedContractReportingPart(type, node)) {
                return
            }
            let blockingByImpl = Dictionary[ISymbol, List[(Contract ISymbol, ProducerName string)]](
                SymbolEqualityComparer.Default
            )
            let seenPairs = HashSet[(Impl ISymbol, Contract ISymbol)](EnvelopeImplContractKeyComparer.Instance)
            for iface in type.AllInterfaces {
                for member in iface.GetMembers() {
                    if member is not IMethodSymbol{MethodKind: MethodKind.Ordinary} && member is not IPropertySymbol {
                        continue
                    }
                    let impl ISymbol? = type.FindImplementationForInterfaceMember(member)
                    let isParameterBackedOwnProperty = impl != nil && SymbolEqualityComparer.Default.Equals(
                        impl.ContainingType,
                        type
                    ) &&
                        IsSynthesizedParameterBackedProperty(impl)
                    if impl == nil ||
                        (
                        SymbolEqualityComparer.Default.Equals(impl.ContainingType, type) &&
                            !isParameterBackedOwnProperty
                    ) {
                        continue
                    }
                    let baseImpl ISymbol? = type.BaseType?.FindImplementationForInterfaceMember(member)
                    if baseImpl != nil && SymbolEqualityComparer.Default.Equals(
                        baseImpl.OriginalDefinition,
                        impl.OriginalDefinition
                    ) {
                        continue
                    }
                    if impl is IMethodSymbol{IsAsync: true} {
                        continue
                    }
                    let declaredType = ObliviousNullabilityAnalyzer.SymbolDeclaredType(impl)
                    let originalDeclaredType = ObliviousNullabilityAnalyzer.SymbolDeclaredType(impl.OriginalDefinition)
                    if !IsTaskReferenceEnvelope(declaredType) || !IsTaskReferenceEnvelope(originalDeclaredType) {
                        continue
                    }
                    if !ObliviousNullabilityAnalyzer.TryGetSourceMember(
                        this.context.Compilation,
                        member.OriginalDefinition,
                        out var owner,
                        out var source
                    ) ||
                        object.ReferenceEquals(owner, this.context.Compilation) ||
                        source == nil ||
                        !this.CrossProjectSourceContractBlocksNullableEnvelope(owner!!, source) {
                        continue
                    }
                    let implKey = impl.OriginalDefinition
                    if !seenPairs.Add((Impl: implKey, Contract: source)) {
                        continue
                    }
                    if !blockingByImpl.TryGetValue(implKey, out var list) {
                        list = List[(Contract ISymbol, ProducerName string)]()
                        blockingByImpl.Add(implKey, list)
                    }
                    let producerName = owner!!.AssemblyName ?? source.ContainingAssembly?.Name ?? "referenced project"
                    list.Add((source, producerName))
                }
            }
            if blockingByImpl.Count == 0 {
                return
            }
            for entry in blockingByImpl.OrderBy(
                (pair KeyValuePair[ISymbol, List[(Contract ISymbol, ProducerName string)]]) -> FormatContractSymbolName(
                    pair.Key
                ),
                StringComparer.Ordinal
            ) {
                let impl = entry.Key
                let state = EnvelopeQueryState()
                let requiresNullable = switch impl {
                    case implMethod is IMethodSymbol: CarriesDirectMaybeNullContract(implMethod) ||
                        this.MethodSymbolReturnsNullableEnvelope(implMethod, state)
                    case implProperty is IPropertySymbol: CarriesDirectMaybeNullContract(implProperty) ||
                        ObliviousNullabilityAnalyzer.HasAllowNullWriteContract(implProperty) ||
                        this.PropertyOrIndexerReturnsNullableEnvelope(implProperty, state)
                    default: false
                }
                if requiresNullable {
                    this.ReportBlockingCrossProjectReturnContract(
                        node,
                        impl,
                        entry.Value,
                        isProperty: impl is IPropertySymbol
                    )
                }
            }
        }

        private func ReportBlockingCrossProjectReturnContract(
            node SyntaxNode,
            symbol ISymbol,
            blockingContracts List[(Contract ISymbol, ProducerName string)],
            isProperty bool
        ) {
            let ordered = blockingContracts
                .OrderBy((entry(Contract ISymbol, ProducerName string)) -> entry.ProducerName, StringComparer.Ordinal)
                .ThenBy(
                (entry(Contract ISymbol, ProducerName string)) -> FormatContractSymbolName(entry.Contract),
                StringComparer.Ordinal
            )
                .ToList()
            let memberName = FormatContractSymbolName(symbol)
            let contractList = string.Join(
                ", ",
                ordered.Select(
                    (entry(Contract ISymbol, ProducerName string)) ->
                    "'${FormatContractSymbolName(entry.Contract)}' in '${entry.ProducerName}'"
                )
            )
            let hasAsyncProducer = ordered.Any(
                (entry(Contract ISymbol, ProducerName string)) -> entry.Contract is IMethodSymbol{IsAsync: true}
            )
            let remedy = if hasAsyncProducer {
                "An async producer method lowers to a non-nullable synthesized Task envelope. " +
                    "Return a non-null Task in the consumer, or replace the async producer signature with a non-async nullable Task contract."
            } else if isProperty {
                "Annotate the owning producer declaration(s) with a nullable property type."
            } else {
                "Annotate the owning producer declaration(s) with [return: MaybeNull] or a nullable return type."
            }
            let message = "'$memberName' returns a nullable task envelope against independently emitted " +
                "non-nullable source contract(s) $contractList. A downstream project cannot widen an " +
                "upstream project's emitted signature. $remedy"
            this.context.ReportUnsupported(
                node,
                message,
                CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
            )
        }

        private func CollectBlockingCrossProjectReturnContracts(symbol ISymbol) List[
            (Contract ISymbol, ProducerName string)
        ] {
            let blocking = List[(Contract ISymbol, ProducerName string)]()
            let visited = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let seenBlocking = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let queue = Queue[ISymbol]()
            let root = symbol.OriginalDefinition
            visited.Add(root)
            queue.Enqueue(root)
            while queue.Count != 0 {
                let current = queue.Dequeue()
                for inherited in EnumerateDirectInheritedContracts(current) {
                    let canonical = inherited.OriginalDefinition
                    if !visited.Add(canonical) {
                        continue
                    }
                    if !ObliviousNullabilityAnalyzer.TryGetSourceMember(
                        this.context.Compilation,
                        canonical,
                        out var owner,
                        out var source
                    ) {
                        continue
                    }
                    if object.ReferenceEquals(owner, this.context.Compilation) {
                        if source != nil {
                            queue.Enqueue(source)
                        }
                        continue
                    }
                    if source != nil && this.CrossProjectSourceContractBlocksNullableEnvelope(owner!!, source) &&
                        seenBlocking.Add(source) {
                        let producerName = owner!!.AssemblyName ??
                            source.ContainingAssembly?.Name ??
                            "referenced project"
                        blocking.Add((source, producerName))
                    }
                }
            }
            return blocking
        }

        private func CrossProjectSourceContractBlocksNullableEnvelope(owner CSharpCompilation, source ISymbol) bool {
            let sourceType = ObliviousNullabilityAnalyzer.SymbolDeclaredType(source)
            return IsTaskReferenceEnvelope(sourceType) && !this.ProducerMemberEmitsNullableContract(owner, source)
        }

        // Answers whether `owner` actually emits `source`'s top-level type as
        // nullable (`T?` reference or `Nullable<T>` value), keeping Task
        // eligibility distinct from emitted nullability and accounting for
        // `async func` lowering of Task envelopes (#5964).
        private func ProducerMemberEmitsNullableContract(owner CSharpCompilation, source ISymbol) bool {
            let sourceType = ObliviousNullabilityAnalyzer.SymbolDeclaredType(source)
            if sourceType == nil {
                return false
            }
            if IsNullableValueType(sourceType) {
                return true
            }
            if !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(sourceType) {
                return false
            }
            if source is IMethodSymbol sourceMethod {
                if sourceMethod.IsAsync && IsTaskReferenceEnvelope(sourceType) {
                    return false
                }
                if sourceType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                    return true
                }
                if ObliviousNullabilityAnalyzer.ReturnContractIsNullable(owner, sourceMethod) {
                    return true
                }
                return !ObliviousNullabilityAnalyzer.IsReferenceReturnEnvelope(sourceMethod) &&
                    sourceType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.None &&
                    ObliviousNullabilityAnalyzer.IsTainted(owner, sourceMethod)
            }
            if source is IPropertySymbol sourceProperty {
                if sourceType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                    return true
                }
                if ObliviousNullabilityAnalyzer.ValueContractIsPromoted(owner, sourceProperty) ||
                    ObliviousNullabilityAnalyzer.HasAllowNullWriteContract(sourceProperty) ||
                    this.DeclaringCompilationPromotes(owner, sourceProperty) {
                    return true
                }
                return sourceType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.None &&
                    ObliviousNullabilityAnalyzer.IsTainted(owner, sourceProperty)
            }
            if source is IFieldSymbol sourceField {
                if sourceType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                    return true
                }
                if ObliviousNullabilityAnalyzer.ValueContractIsPromoted(owner, sourceField) ||
                    ObliviousNullabilityAnalyzer.HasAllowNullWriteContract(sourceField) ||
                    this.DeclaringCompilationPromotes(owner, sourceField) {
                    return true
                }
                return sourceType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.None &&
                    ObliviousNullabilityAnalyzer.IsTainted(owner, sourceField)
            }
            return false
        }

        private func ConsumerMemberRequiresNullableEnvelope(
            symbol ISymbol,
            returnExpressions IEnumerable[ExpressionSyntax],
            emittedType GTypeReference?
        ) bool {
            if emittedType?.IsNullable == true {
                return true
            }
            let declaredType = ObliviousNullabilityAnalyzer.SymbolDeclaredType(symbol)
            if declaredType?.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated ||
                CarriesDirectMaybeNullContract(symbol) ||
                ObliviousNullabilityAnalyzer.HasAllowNullWriteContract(symbol) {
                return true
            }
            let model = this.context.SemanticModel
            let state = EnvelopeQueryState()
            state.ActiveDepth.Add((Symbol: symbol.OriginalDefinition, ArrayElement: false), 0)
            for expression in returnExpressions {
                if this.ExpressionEnvelopeMayBeNull(expression, model, state) {
                    return true
                }
            }
            if symbol is IPropertySymbol rootProperty {
                let canonicalProp = rootProperty.OriginalDefinition
                if this.MemberMayObserveClrDefaultNull(canonicalProp, state) ||
                    this.MemberReceivesNullableWriteInCompilation(canonicalProp, state) {
                    return true
                }
            }
            return false
        }

        private func ExpressionEnvelopeMayBeNull(
            expression ExpressionSyntax?,
            model SemanticModel,
            state EnvelopeQueryState? = nil
        ) bool {
            if expression == nil {
                return false
            }
            var operation = GetEnvelopeExpressionOperation(expression, model)
            if operation == nil && IsSuppressedNullableSyntax(expression) {
                var unwrapped ExpressionSyntax = expression
                var keepUnwrapping = true
                while keepUnwrapping {
                    switch unwrapped {
                        case parenthesized is ParenthesizedExpressionSyntax {
                            unwrapped = parenthesized.Expression
                        }
                        case checkedExpression is CheckedExpressionSyntax {
                            unwrapped = checkedExpression.Expression
                        }
                        case suppress is PostfixUnaryExpressionSyntax when suppress.IsKind(
                            SyntaxKind.SuppressNullableWarningExpression
                        ) {
                            unwrapped = suppress.Operand
                        }
                        default {
                            keepUnwrapping = false
                        }
                    }
                }
                let innerConversion = ObliviousNullabilityAnalyzer.GetResultConversion(unwrapped, model)
                if innerConversion?.OperatorMethod != nil {
                    operation = innerConversion
                } else if model.GetOperation(unwrapped)
                    ?.Parent is IConversionOperation{OperatorMethod: not nil} parentConv {
                    operation = parentConv
                } else {
                    return false
                }
            }
            if operation != nil {
                return this.OperationEnvelopeMayBeNull(operation, model, state)
            }
            return false
        }

        private func GetEnvelopeExpressionOperation(expression ExpressionSyntax, model SemanticModel) IOperation? {
            return ObliviousNullabilityAnalyzer.GetResultConversion(expression, model) ?? model.GetOperation(
                Unparenthesize(expression)
            )
        }

        private func OperationEnvelopeMayBeNull(
            operation IOperation?,
            model SemanticModel,
            state EnvelopeQueryState?
        ) bool {
            if operation == nil {
                return false
            }
            if operation is IConversionOperation conversion {
                if conversion.IsTryCast {
                    return true
                }
                if conversion.OperatorMethod is {} operatorMethod {
                    if operatorMethod.Parameters.Length == 1 &&
                        !IsNullableValueType(operatorMethod.Parameters[0].Type) &&
                        IsNullableValueType(conversion.Operand.Type) &&
                        (
                        ObliviousNullabilityAnalyzer.IsDirectlyNullable(conversion, model, respectNullGuards: true) ||
                            this.OperationEnvelopeMayBeNull(conversion.Operand, model, state)
                    ) {
                        return true
                    }
                    return this.CallResultMayBeNull(operatorMethod, CallActuals(conversion), model, state)
                }
                if IsSuppressedNullableSyntax(conversion.Syntax) {
                    return false
                }
                if conversion.Type?.IsValueType == true && !IsNullableValueType(conversion.Type) {
                    return false
                }
                return this.OperationEnvelopeMayBeNull(conversion.Operand, model, state)
            }
            if operation.Type?.IsValueType == true && !IsNullableValueType(operation.Type) {
                return false
            }
            if IsSuppressedNullableSyntax(operation.Syntax) {
                return false
            }
            switch operation {
                case assignment is ISimpleAssignmentOperation {
                    return this.OperationEnvelopeMayBeNull(assignment.Value, model, state)
                }
                // A compound write stores the operator result after its output conversion (#5964).
                case compound is ICompoundAssignmentOperation {
                    if compound.OutConversion.IsUserDefined &&
                        compound.OutConversion.MethodSymbol is {} outConversion &&
                        this.MethodSymbolReturnsNullableEnvelope(outConversion, state) {
                        return true
                    }
                    if compound.OperatorMethod != nil {
                        return this.OperatorCallResultMayBeNull(compound, compound.IsLifted, model, state)
                    }
                    return ObliviousNullabilityAnalyzer.IsDirectlyNullable(compound, model, respectNullGuards: true)
                }
                // A prefix form yields the stored operator result; a postfix form yields the old value.
                case increment is IIncrementOrDecrementOperation {
                    return if increment.IsPostfix {
                        this.OperationEnvelopeMayBeNull(increment.Target, model, state)
                    } else {
                        this.IncrementResultMayBeNull(increment, model, state)
                    }
                }
                case binary is IBinaryOperation{OperatorMethod: {}} {
                    return this.OperatorCallResultMayBeNull(binary, binary.IsLifted, model, state)
                }
                case unary is IUnaryOperation{OperatorMethod: {}} {
                    return this.OperatorCallResultMayBeNull(unary, unary.IsLifted, model, state)
                }
                case coalesceAssignment is ICoalesceAssignmentOperation {
                    return this.OperationEnvelopeMayBeNull(coalesceAssignment.Target, model, state) &&
                        this.OperationEnvelopeMayBeNull(coalesceAssignment.Value, model, state)
                }
                case coalesce is ICoalesceOperation {
                    // ICoalesceOperation.ValueConversion runs on the non-null left branch
                    // before returning, without executing WhenNull. Evaluate the converted
                    // non-null branch separately from the null/fallback branch (#5964).
                    let leftDefinitelyNull = IsDefinitelyNullOperation(coalesce.Value)
                    if !leftDefinitelyNull &&
                        coalesce.ValueConversion.IsUserDefined &&
                        coalesce.ValueConversion.MethodSymbol is {} valueConvMethod &&
                        this.MethodSymbolReturnsNullableEnvelope(valueConvMethod, state) {
                        return true
                    }
                    return (leftDefinitelyNull || this.OperationEnvelopeMayBeNull(coalesce.Value, model, state)) &&
                        this.OperationEnvelopeMayBeNull(coalesce.WhenNull, model, state)
                }
                case conditional is IConditionalOperation {
                    return this.OperationEnvelopeMayBeNull(conditional.WhenTrue, model, state) ||
                        this.OperationEnvelopeMayBeNull(conditional.WhenFalse, model, state)
                }
                case switchExpression is ISwitchExpressionOperation {
                    return switchExpression.Arms.Any(
                        (arm ISwitchExpressionArmOperation) -> this.OperationEnvelopeMayBeNull(arm.Value, model, state)
                    )
                }
                case literal is ILiteralOperation {
                    return literal.ConstantValue.HasValue && literal.ConstantValue.Value == nil
                }
                case defaultValue is IDefaultValueOperation {
                    return defaultValue.Type == nil ||
                        defaultValue.Type?.IsReferenceType == true ||
                        IsNullableValueType(defaultValue.Type) ||
                        (
                        defaultValue.Type is ITypeParameterSymbol typeParam &&
                            !typeParam.HasValueTypeConstraint &&
                            !typeParam.HasUnmanagedTypeConstraint
                    )
                }
                case creation is IObjectCreationOperation {
                    return IsNullableValueType(creation.Type) && creation.Arguments.Length == 0
                }
                case IConditionalAccessOperation {
                    return true
                }
                case awaitOperation is IAwaitOperation {
                    return this.AwaitedResultMayBeNull(
                        awaitOperation.Type,
                        awaitOperation.Operation.Syntax as ExpressionSyntax,
                        awaitOperation,
                        model
                    )
                }
            }
            if operation.Syntax is ExpressionSyntax syntax && this.IsProvenNonNullLeafRead(syntax, model) {
                return false
            }
            switch operation {
                case invocation is IInvocationOperation {
                    // Synchronous awaiter `.GetAwaiter().GetResult()` projects the
                    // inner Task result rather than external `GetResult` metadata (#5964).
                    if invocation.Syntax is ExpressionSyntax invocationSyntax &&
                        ObliviousNullabilityAnalyzer.TryGetSynchronousAwaiterTarget(
                        invocationSyntax,
                        model,
                        out var awaitedTask
                    ) &&
                        awaitedTask != nil {
                        return this.AwaitedResultMayBeNull(invocation.Type, awaitedTask, invocation, model)
                    }
                    // NotNullIfNotNull proves non-null return from a non-null argument,
                    // never the converse; fall through to the method contract when the
                    // argument may be null (#5964).
                    if invocation.Syntax is ExpressionSyntax postconditionSyntax &&
                        ConditionalNotNullPostcondition.TryGetForwardedArgument(
                        postconditionSyntax,
                        (node ExpressionSyntax) -> model.GetSymbolInfo(node).Symbol,
                        out var forwardedArgument
                    ) &&
                        forwardedArgument != nil &&
                        !this.ExpressionEnvelopeMayBeNull(forwardedArgument, model, state) {
                        return false
                    }
                    return this.CallResultMayBeNull(invocation.TargetMethod, CallActuals(invocation), model, state)
                }
                case propertyReference is IPropertyReferenceOperation {
                    // `Task<T>.Result` and `ValueTask<T>.Result` project the payload of their receiver.
                    if propertyReference.Instance?.Syntax is ExpressionSyntax resultReceiver &&
                        this.IsTrustedTaskResultProperty(propertyReference.Property, model.Compilation) {
                        return this.AwaitedResultMayBeNull(
                            propertyReference.Type,
                            resultReceiver,
                            propertyReference,
                            model
                        )
                    }
                    // A span indexer reads an element of its receiver's contents.
                    if this.IsTrustedSpanIndexer(propertyReference.Property) &&
                        propertyReference.Instance is {} spanReceiver {
                        return this.SpreadOperandHasNullableElement(spanReceiver, model, state)
                    }
                    // An indexer getter that returns a parameter returns the argument of this access.
                    if propertyReference.Property.GetMethod is {} indexerGetter &&
                        !propertyReference.Arguments.IsEmpty {
                        let indexActuals = [indexerGetter.Parameters.Length]IOperation?
                        for argument in propertyReference.Arguments {
                            if argument.Parameter is {} indexFormal && indexFormal.Ordinal < indexActuals.Length {
                                indexActuals[indexFormal.Ordinal] = argument.Value
                            }
                        }
                        if this.BoundActualsMayBeNull(indexerGetter, indexActuals, model, state) {
                            return true
                        }
                    }
                    return this.PropertyOrIndexerReturnsNullableEnvelope(propertyReference.Property, state)
                }
                // `span[^i]` binds the span indexer through an implicit index.
                case implicitIndexer is IImplicitIndexerReferenceOperation when
                implicitIndexer.IndexerSymbol is IPropertySymbol implicitSpanIndexer && this.IsTrustedSpanIndexer(
                    implicitSpanIndexer
                ) {
                    return this.SpreadOperandHasNullableElement(implicitIndexer.Instance, model, state)
                }
                case fieldReference is IFieldReferenceOperation {
                    if fieldReference.Field.ContainingType?.IsTupleType == true {
                        if fieldReference.Syntax is ExpressionSyntax fieldSyntax &&
                            ObliviousNullabilityAnalyzer.IsTupleElementTainted(
                            model.Compilation as CSharpCompilation ?? this.context.Compilation,
                            fieldSyntax,
                            model,
                            this.context.SiblingCompilations
                        ) {
                            return true
                        }
                        var tupleInstance = fieldReference.Instance
                        while tupleInstance is IConversionOperation conv &&
                            conv.OperatorMethod == nil &&
                            !conv.IsTryCast {
                            tupleInstance = conv.Operand
                        }
                        if tupleInstance is ITupleOperation tupleOp {
                            let targetField = fieldReference.Field.CorrespondingTupleField ?? fieldReference.Field
                            let elements = fieldReference.Field.ContainingType!!.TupleElements
                            for var i = 0; i < elements.Length && i < tupleOp.Elements.Length; i++ {
                                if SymbolEqualityComparer.Default.Equals(
                                    elements[i].CorrespondingTupleField ?? elements[i],
                                    targetField
                                ) {
                                    return this.OperationEnvelopeMayBeNull(tupleOp.Elements[i], model, state)
                                }
                            }
                        }
                    }
                    return this.StorageSymbolReceivesNullableEnvelope(fieldReference.Field, state)
                }
                case localReference is ILocalReferenceOperation {
                    return this.StorageSymbolReceivesNullableEnvelope(localReference.Local, state)
                }
                case parameterReference is IParameterReferenceOperation {
                    return this.StorageSymbolReceivesNullableEnvelope(parameterReference.Parameter, state)
                }
                case arrayElement is IArrayElementReferenceOperation {
                    if arrayElement.Syntax is ExpressionSyntax elementSyntax && this.IsNullableArrayElementAccess(
                        elementSyntax
                    ) {
                        return true
                    }
                    if this.ArrayElementReadIsProvenInitializedNonNull(arrayElement, model, state) {
                        return false
                    }
                    if ObliviousNullabilityAnalyzer.IsDirectlyNullable(arrayElement, model, respectNullGuards: true) {
                        return true
                    }
                    return this.ArrayReferenceHasNullableElement(arrayElement.ArrayReference, model, state)
                }
                default {
                    return ObliviousNullabilityAnalyzer.IsDirectlyNullable(operation, model, respectNullGuards: true)
                }
            }
        }

        private func TypeMayBeDefaultNull(type ITypeSymbol?) bool -> type == nil ||
            type.IsReferenceType ||
            IsNullableValueType(type) ||
            (
            type is ITypeParameterSymbol typeParam &&
                !typeParam.HasValueTypeConstraint &&
                !typeParam.HasUnmanagedTypeConstraint
        )

        private func ArrayElementReadIsProvenInitializedNonNull(
            arrayElement IArrayElementReferenceOperation,
            model SemanticModel,
            state EnvelopeQueryState?
        ) bool {
            if arrayElement.ArrayReference is not ILocalReferenceOperation localRef ||
                arrayElement.Indices.Length != 1 {
                return false
            }
            let arraySymbol = localRef.Local.OriginalDefinition
            if this.GetEnvelopeCompilationIndex(state).CapturedOrByRefArrayVariables.Contains(arraySymbol) {
                return false
            }
            let readNode = arrayElement.Syntax
            var enclosingStmt SyntaxNode? = readNode
            while enclosingStmt != nil && enclosingStmt is not StatementSyntax {
                enclosingStmt = enclosingStmt.Parent
            }
            if enclosingStmt == nil || enclosingStmt.Parent is not BlockSyntax block {
                return false
            }
            let stmtIndex = block.Statements.IndexOf(cast[StatementSyntax](enclosingStmt))
            if stmtIndex <= 0 {
                return false
            }
            let readConstIndex int32? = if arrayElement.Indices[0].ConstantValue.HasValue &&
                arrayElement.Indices[0].ConstantValue.Value is int32 idx {
                idx
            } else {
                default(int32?)
            }
            var exactIndexAssignedNonNull = false
            var allElementsNonNull = false
            var allocatedLen int32? = nil
            var arrayEscaped = true
            let filledIndices = HashSet[int32]()
            let arrayElementType = (
                ObliviousNullabilityAnalyzer.SymbolDeclaredType(arraySymbol) as IArrayTypeSymbol
            )?.ElementType ??
                this.context.Compilation.GetSpecialType(SpecialType.System_Object)
            let CheckNonNullWrite = (assign AssignmentExpressionSyntax) ->
            !this.OperationEnvelopeMayBeNull(model.GetOperation(assign), model, state)
            let ClassifyFreshArrayCreation = (expr ExpressionSyntax) -> {
                let op = GetEnvelopeExpressionOperation(expr, model)
                switch op {
                    case creation is IArrayCreationOperation {
                        if creation.Initializer != nil {
                            var allNonNull = true
                            for elemVal in this.ArrayInitializerLeaves(creation.Initializer!!) {
                                if this.OperationEnvelopeMayBeNull(elemVal, model, state) {
                                    allNonNull = false
                                    break
                                }
                            }
                            return (Fresh: true, AllNonNull: allNonNull, SizedLen: default(int32?))
                        }
                        let sizedLen int32? = if creation.DimensionSizes.Length == 1 &&
                            creation.DimensionSizes[0].ConstantValue.HasValue &&
                            creation.DimensionSizes[0].ConstantValue.Value is int32 len &&
                            len > 0 &&
                            len <= 64 {
                            len
                        } else {
                            default(int32?)
                        }
                        return (Fresh: true, AllNonNull: false, SizedLen: sizedLen)
                    }
                    case col is ICollectionExpressionOperation {
                        var allNonNull = true
                        for elemVal in col.Elements {
                            if elemVal is ISpreadOperation spread {
                                if this.SpreadOperandHasNullableElement(spread.Operand, model, state) {
                                    allNonNull = false
                                    break
                                }
                            } else if this.OperationEnvelopeMayBeNull(elemVal, model, state) {
                                allNonNull = false
                                break
                            }
                        }
                        return (Fresh: true, AllNonNull: allNonNull, SizedLen: default(int32?))
                    }
                    default {
                        return (Fresh: false, AllNonNull: false, SizedLen: default(int32?))
                    }
                }
            }
            let IsReadOnlyArrayRef = (id IdentifierNameSyntax) -> {
                var expr SyntaxNode = id
                while expr.Parent is ParenthesizedExpressionSyntax paren {
                    expr = paren
                }
                if expr.Parent is MemberAccessExpressionSyntax ma &&
                    ma.Expression == expr &&
                    (
                    ma.Name.Identifier.ValueText == "Length" ||
                        ma.Name.Identifier.ValueText == "LongLength" ||
                        ma.Name.Identifier.ValueText == "Rank"
                ) {
                    return true
                }
                if expr.Parent is BinaryExpressionSyntax bin &&
                    (bin.IsKind(SyntaxKind.EqualsExpression) || bin.IsKind(SyntaxKind.NotEqualsExpression)) &&
                    ((bin.Left == expr && IsNullLiteral(bin.Right)) || (bin.Right == expr && IsNullLiteral(bin.Left))) {
                    return true
                }
                if expr.Parent is IsPatternExpressionSyntax pat && pat.Expression == expr {
                    let isNullCheck = switch pat.Pattern {
                        case ConstantPatternSyntax{Expression: LiteralExpressionSyntax lit} when lit.IsKind(
                            SyntaxKind.NullLiteralExpression
                        ): true
                        case UnaryPatternSyntax{
                            Pattern: ConstantPatternSyntax{Expression: LiteralExpressionSyntax nlit}
                        } when nlit.IsKind(SyntaxKind.NullLiteralExpression): true
                        default: false
                    }
                    if isNullCheck {
                        return true
                    }
                }
                if expr.Parent is ElementAccessExpressionSyntax elem && elem.Expression == expr {
                    var elemNode SyntaxNode = elem
                    while elemNode.Parent is ParenthesizedExpressionSyntax paren {
                        elemNode = paren
                    }
                    return switch elemNode.Parent {
                        case assign is AssignmentExpressionSyntax when assign.Left == elemNode: false
                        case RefExpressionSyntax: false
                        case ArgumentSyntax{RefKindKeyword: {} rk} when !rk.IsKind(SyntaxKind.None): false
                        case PrefixUnaryExpressionSyntax prefix when
                        prefix.IsKind(SyntaxKind.PreIncrementExpression) || prefix.IsKind(
                            SyntaxKind.PreDecrementExpression
                        ) ||
                            prefix.IsKind(SyntaxKind.AddressOfExpression): false
                        case PostfixUnaryExpressionSyntax postfix when
                        postfix.IsKind(SyntaxKind.PostIncrementExpression) || postfix.IsKind(
                            SyntaxKind.PostDecrementExpression
                        ): false
                        case TupleExpressionSyntax: false
                        default: true
                    }
                }
                var argExpr SyntaxNode = expr
                while true {
                    if argExpr.Parent is ParenthesizedExpressionSyntax paren {
                        argExpr = paren
                    } else if argExpr.Parent is CastExpressionSyntax castExpr && castExpr.Expression == argExpr {
                        argExpr = castExpr
                    } else if argExpr.Parent is ConditionalExpressionSyntax cond &&
                        (cond.WhenTrue == argExpr || cond.WhenFalse == argExpr) {
                        argExpr = cond
                    } else if argExpr.Parent is BinaryExpressionSyntax coal && coal.IsKind(
                        SyntaxKind.CoalesceExpression
                    ) {
                        argExpr = coal
                    } else if argExpr.Parent is SwitchExpressionArmSyntax arm &&
                        arm.Expression == argExpr &&
                        arm.Parent is SwitchExpressionSyntax sw {
                        argExpr = sw
                    } else {
                        break
                    }
                }
                if argExpr.Parent is ArgumentSyntax arg && arg.RefKindKeyword.IsKind(SyntaxKind.None) &&
                    arg.Parent?.Parent is InvocationExpressionSyntax inv &&
                    this.InvocationIsKnownPureNonAliasing(inv, arrayElementType, model) {
                    return true
                }
                return false
            }
            let StatementEscapesArray = (node SyntaxNode, ignoreId SyntaxNode?) -> {
                for desc in node.DescendantNodesAndSelf() {
                    if desc is IdentifierNameSyntax id && !object.ReferenceEquals(id, ignoreId) &&
                        SymbolEqualityComparer.Default.Equals(
                        model.GetSymbolInfo(id).Symbol?.OriginalDefinition,
                        arraySymbol
                    ) &&
                        !IsReadOnlyArrayRef(id) {
                        return true
                    }
                }
                return false
            }
            for var i = 0; i < stmtIndex; i++ {
                let stmt = block.Statements[i]
                if stmt is LabeledStatementSyntax {
                    arrayEscaped = true
                    allElementsNonNull = false
                    exactIndexAssignedNonNull = false
                    filledIndices.Clear()
                    continue
                }
                if stmt is LocalDeclarationStatementSyntax localDecl {
                    var matchedDecl = false
                    for declarator in localDecl.Declaration.Variables {
                        if declarator.Initializer != nil && SymbolEqualityComparer.Default.Equals(
                            model.GetDeclaredSymbol(declarator)?.OriginalDefinition,
                            arraySymbol
                        ) {
                            matchedDecl = true
                            exactIndexAssignedNonNull = false
                            filledIndices.Clear()
                            let fresh = ClassifyFreshArrayCreation(declarator.Initializer!!.Value)
                            allocatedLen = fresh.SizedLen
                            allElementsNonNull = fresh.AllNonNull
                            arrayEscaped = !fresh.Fresh
                            if StatementEscapesArray(declarator.Initializer!!.Value, nil) {
                                arrayEscaped = true
                                allElementsNonNull = false
                            }
                        } else if declarator.Initializer != nil &&
                            StatementEscapesArray(declarator.Initializer!!.Value, nil) {
                            arrayEscaped = true
                            allElementsNonNull = false
                            exactIndexAssignedNonNull = false
                            filledIndices.Clear()
                        }
                    }
                    if matchedDecl {
                        continue
                    }
                }
                if stmt is ExpressionStatementSyntax exprStmt &&
                    exprStmt.Expression is AssignmentExpressionSyntax assign &&
                    assign.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                    if SymbolEqualityComparer.Default.Equals(
                        model.GetSymbolInfo(assign.Left).Symbol?.OriginalDefinition,
                        arraySymbol
                    ) {
                        exactIndexAssignedNonNull = false
                        filledIndices.Clear()
                        let fresh = ClassifyFreshArrayCreation(assign.Right)
                        allocatedLen = fresh.SizedLen
                        let rhsEscapes = StatementEscapesArray(assign.Right, nil)
                        arrayEscaped = !fresh.Fresh || rhsEscapes
                        allElementsNonNull = !arrayEscaped && fresh.AllNonNull
                        continue
                    }
                    if assign.Left is ElementAccessExpressionSyntax elemAccess &&
                        elemAccess.ArgumentList.Arguments.Count == 1 &&
                        SymbolEqualityComparer.Default.Equals(
                        model.GetSymbolInfo(elemAccess.Expression).Symbol?.OriginalDefinition,
                        arraySymbol
                    ) {
                        if StatementEscapesArray(assign.Right, nil) ||
                            StatementEscapesArray(elemAccess.ArgumentList, nil) {
                            arrayEscaped = true
                            allElementsNonNull = false
                            exactIndexAssignedNonNull = false
                            filledIndices.Clear()
                            continue
                        }
                        let writeIdxConst = model.GetConstantValue(elemAccess.ArgumentList.Arguments[0].Expression)
                        if writeIdxConst.HasValue && writeIdxConst.Value is int32 writeIdx {
                            if !arrayEscaped && CheckNonNullWrite(assign) {
                                if readConstIndex != nil && writeIdx == readConstIndex {
                                    exactIndexAssignedNonNull = true
                                }
                                if allocatedLen != nil && writeIdx >= 0 && writeIdx < allocatedLen {
                                    filledIndices.Add(writeIdx)
                                }
                            } else {
                                allElementsNonNull = false
                                if readConstIndex != nil && writeIdx == readConstIndex {
                                    exactIndexAssignedNonNull = false
                                }
                                filledIndices.Remove(writeIdx)
                            }
                            continue
                        }
                        // Dynamic-index write may overwrite any previously initialized slot.
                        if arrayEscaped || !CheckNonNullWrite(assign) {
                            allElementsNonNull = false
                            exactIndexAssignedNonNull = false
                            filledIndices.Clear()
                        }
                        continue
                    }
                }
                // Any non-read-only reference (escape to call like Array.Clear/helper,
                // alias assignment, method call, ref element, lambda capture) or write
                // invalidates content stability until a fresh array allocation.
                if StatementEscapesArray(stmt, nil) {
                    arrayEscaped = true
                    allElementsNonNull = false
                    exactIndexAssignedNonNull = false
                    filledIndices.Clear()
                    continue
                }
                for desc in stmt.DescendantNodes() {
                    if CSharpToGSharpTranslator.SyntaxNodeWritesSymbol(desc, arraySymbol, model) ||
                        (
                        desc is AssignmentExpressionSyntax nestedAssign &&
                            nestedAssign.Left is ElementAccessExpressionSyntax nestedElem &&
                            SymbolEqualityComparer.Default.Equals(
                            model.GetSymbolInfo(nestedElem.Expression).Symbol?.OriginalDefinition,
                            arraySymbol
                        )
                    ) {
                        allElementsNonNull = false
                        exactIndexAssignedNonNull = false
                        filledIndices.Clear()
                        break
                    }
                }
            }
            if arrayEscaped || StatementEscapesArray(enclosingStmt, arrayElement.ArrayReference.Syntax) {
                return false
            }
            if allElementsNonNull || exactIndexAssignedNonNull {
                return true
            }
            return allocatedLen != nil && filledIndices.Count == allocatedLen
        }

        private func ArrayReferenceHasNullableElement(
            arrayReference IOperation?,
            model SemanticModel,
            state EnvelopeQueryState?
        ) bool {
            var current = arrayReference
            while current is IConversionOperation conversion &&
                conversion.OperatorMethod == nil &&
                !conversion.IsTryCast {
                current = conversion.Operand
            }
            switch current {
                case conditional is IConditionalOperation {
                    return this.ArrayReferenceHasNullableElement(conditional.WhenTrue, model, state) ||
                        this.ArrayReferenceHasNullableElement(conditional.WhenFalse, model, state)
                }
                case switchExpr is ISwitchExpressionOperation {
                    return switchExpr.Arms.Any(
                        (arm ISwitchExpressionArmOperation) -> this.ArrayReferenceHasNullableElement(
                            arm.Value,
                            model,
                            state
                        )
                    )
                }
                case coalesce is ICoalesceOperation {
                    return this.ArrayReferenceHasNullableElement(coalesce.Value, model, state) ||
                        this.ArrayReferenceHasNullableElement(coalesce.WhenNull, model, state)
                }
                case assign is ISimpleAssignmentOperation {
                    return this.ArrayReferenceHasNullableElement(assign.Value, model, state)
                }
                case coalesceAssign is ICoalesceAssignmentOperation {
                    return this.ArrayReferenceHasNullableElement(coalesceAssign.Target, model, state) ||
                        this.ArrayReferenceHasNullableElement(coalesceAssign.Value, model, state)
                }
                case creation is IArrayCreationOperation {
                    if creation.Initializer != nil {
                        for element in this.ArrayInitializerLeaves(creation.Initializer!!) {
                            if this.OperationEnvelopeMayBeNull(element, model, state) {
                                return true
                            }
                        }
                        return false
                    }
                    if creation.Type is IArrayTypeSymbol arrayType && this.TypeMayBeDefaultNull(arrayType.ElementType) {
                        let isZeroLength = creation.DimensionSizes.Any(
                            (dim IOperation) -> dim.ConstantValue.HasValue &&
                                dim.ConstantValue.Value is int32 len &&
                                len == 0
                        )
                        return !isZeroLength
                    }
                    return false
                }
                case collection is ICollectionExpressionOperation {
                    // A custom constructor, `Add` method, or collection builder can add elements.
                    if collection.Type is not IArrayTypeSymbol &&
                        collection.ConstructMethod != nil &&
                        !this.IsTrustedFrameworkMember(collection.ConstructMethod) {
                        return this.SequenceElementMayBeNull(collection.Type, declaredContract: false)
                    }
                    for element in collection.Elements {
                        if element is ISpreadOperation spread {
                            if this.SpreadOperandHasNullableElement(spread.Operand, model, state) {
                                return true
                            }
                        } else if this.OperationEnvelopeMayBeNull(element, model, state) {
                            return true
                        }
                    }
                    return false
                }
                // A source body proves its returned contents; a declared result type proves them only
                // through an element contract.
                case invocation is IInvocationOperation {
                    return this.MemberReturnsNullableElements(invocation.TargetMethod, invocation.Type, state)
                }
                case propRef is IPropertyReferenceOperation {
                    return this.MemberReturnsNullableElements(propRef.Property, propRef.Type, state)
                }
            }
            let arraySymbol ISymbol? = switch current {
                case localRef is ILocalReferenceOperation: localRef.Local.OriginalDefinition
                case fieldRef is IFieldReferenceOperation: fieldRef.Field.OriginalDefinition
                default: default(ISymbol?)
            }
            if arraySymbol == nil {
                // Issue #5964: an unknown array source, such as a parameter, may hold null elements.
                // A value without an element contract, such as an `object` parameter, proves nothing.
                return current is not ILiteralOperation &&
                    current is not IDefaultValueOperation &&
                    current != nil &&
                    (
                    current.Type is IArrayTypeSymbol unknownArray && this.TypeMayBeDefaultNull(
                        unknownArray.ElementType
                    ) ||
                        (current.Type != nil && !this.TypeHasElementContract(current.Type))
                )
            }
            return this.EvaluateIntrinsicEnvelopeSymbol(
                arraySymbol,
                state,
                (innerState EnvelopeQueryState) -> {
                    // A foreach array variable holds the element arrays of its sequence. Later element
                    // writes and escapes still apply below.
                    if arraySymbol is ILocalSymbol loopArray && this.IterationOriginMayBeNull(
                        loopArray,
                        elementContents: true,
                        innerState
                    ) {
                        return true
                    }
                    // A pattern variable holds the array that its pattern matched; an unknown input is
                    // unproven.
                    if arraySymbol is ILocalSymbol patternArray &&
                        patternArray.DeclaringSyntaxReferences.FirstOrDefault() is {} patternArrayRef {
                        using let patternArrayScope = this.context.UseSemanticModelForSymbol(
                            patternArrayRef.SyntaxTree,
                            patternArray
                        )
                        if patternArrayScope != nil && this.DeclaringPatternOf(
                            patternArray,
                            this.context.SemanticModel
                        ) is {} arrayPattern {
                            // A pattern can narrow a wider input; the shared contents query proves
                            // only origins with an element contract.
                            let matched = this.PatternInputOf(arrayPattern, allowNested: false)
                            if matched == nil {
                                if this.TypeMayBeDefaultNull((patternArray.Type as IArrayTypeSymbol)?.ElementType) {
                                    return true
                                }
                            } else if this.ArrayReferenceHasNullableElement(
                                matched,
                                this.context.SemanticModel,
                                innerState
                            ) {
                                return true
                            }
                        }
                    }
                    if arraySymbol is IFieldSymbol arrayField {
                        for reference in arrayField.DeclaringSyntaxReferences {
                            let syntax = reference.GetSyntax()
                            using let fieldModelScope = this.context.UseSemanticModelForSymbol(
                                syntax.SyntaxTree,
                                arrayField
                            )
                            if fieldModelScope != nil &&
                                syntax is VariableDeclaratorSyntax{Initializer: {} fieldInit} &&
                                this.ArrayReferenceHasNullableElement(
                                GetEnvelopeExpressionOperation(fieldInit.Value, this.context.SemanticModel),
                                this.context.SemanticModel,
                                innerState
                            ) {
                                return true
                            }
                        }
                    }
                    let scope_ = this.GetNullabilityScope(arraySymbol)
                    if scope_ == nil {
                        return false
                    }
                    let scopeOwner = this.context.SourceCompilation(arraySymbol) ??
                        (
                        if arraySymbol.ContainingSymbol != nil {
                            this.context.SourceCompilation(arraySymbol.ContainingSymbol)
                        } else {
                            default(CSharpCompilation?)
                        }
                    )
                    if scopeOwner == nil || !scopeOwner.ContainsSyntaxTree(scope_.SyntaxTree) {
                        return false
                    }
                    let index = this.GetOrBuildScopeWriteIndex(scope_, scopeOwner, innerState)
                    using let scopeModel = this.context.UseSemanticModelFor(scope_.SyntaxTree, scopeOwner)
                    let owningModel = this.context.SemanticModel
                    if index.ByRefWrites.Contains(arraySymbol) || index.ByRefArrayElementWrites.Contains(arraySymbol) {
                        return true
                    }
                    // A deconstruction writes the value paired with the written symbol; an unpaired
                    // value is unproven.
                    let WrittenContentsMayBeNull = (assignment ExpressionSyntax, written ISymbol) -> {
                        let writeOp = owningModel.GetOperation(assignment)
                        if writeOp is not IDeconstructionAssignmentOperation deconstruct {
                            return this.ArrayReferenceHasNullableElement(writeOp, owningModel, innerState)
                        }
                        var pairedMayBeNull = false
                        this.ForEachDeconstructionPair(
                            deconstruct.Target,
                            deconstruct.Value,
                            (elemTarget IOperation, elemValue IOperation?, elemType ITypeSymbol?) -> {
                                if !pairedMayBeNull && this.DeconstructionElementMatchesSymbol(
                                    elemTarget,
                                    written,
                                    ownReceiverOnly: false
                                ) {
                                    pairedMayBeNull = if elemValue == nil {
                                        this.TypeMayBeDefaultNull(
                                            (
                                                ObliviousNullabilityAnalyzer.SymbolDeclaredType(
                                                    written
                                                ) as IArrayTypeSymbol
                                            )?.ElementType
                                        )
                                    } else {
                                        this.ArrayReferenceHasNullableElement(elemValue, owningModel, innerState)
                                    }
                                }
                            }
                        )
                        return pairedMayBeNull
                    }
                    for alias in EnumerateScopeRefAliases(index.RefAliases, arraySymbol) {
                        if index.ByRefWrites.Contains(alias) {
                            return true
                        }
                        if index.Assignments.TryGetValue(alias, out var aliasAssigns) {
                            for assignment in aliasAssigns {
                                if WrittenContentsMayBeNull(assignment, alias) {
                                    return true
                                }
                            }
                        }
                    }
                    if index.ElementRefAliases.TryGetValue(arraySymbol, out var elemAliases) {
                        let seenElem = HashSet[ISymbol](SymbolEqualityComparer.Default)
                        let elemQueue = Queue[ISymbol]()
                        for seed in elemAliases {
                            if seenElem.Add(seed) {
                                elemQueue.Enqueue(seed)
                            }
                        }
                        while elemQueue.Count != 0 {
                            let elemAlias = elemQueue.Dequeue()
                            if index.ByRefWrites.Contains(elemAlias) {
                                return true
                            }
                            if index.Assignments.TryGetValue(elemAlias, out var elemAliasAssigns) {
                                for assignment in elemAliasAssigns {
                                    if this.AssignmentWriteToSymbolMayBeNull(
                                        assignment,
                                        elemAlias,
                                        owningModel,
                                        innerState
                                    ) {
                                        return true
                                    }
                                }
                            }
                            if index.RefAliases.TryGetValue(elemAlias, out var nextAliases) {
                                for nextAlias in nextAliases {
                                    if seenElem.Add(nextAlias) {
                                        elemQueue.Enqueue(nextAlias)
                                    }
                                }
                            }
                        }
                    }
                    let compilationIndex = this.GetEnvelopeCompilationIndex(innerState)
                    let storageOwner = this.ResolveEnvelopeArrayStorageOwner(arraySymbol, owningModel, innerState)
                    if compilationIndex.ArrayContentEscapes.Contains(arraySymbol) ||
                        compilationIndex.ArrayContentEscapes.Contains(storageOwner.OriginalDefinition) {
                        return true
                    }
                    if index.Initializers.TryGetValue(arraySymbol, out var inits) {
                        for declarator in inits {
                            if this.ArrayReferenceHasNullableElement(
                                GetEnvelopeExpressionOperation(declarator.Initializer!!.Value, owningModel),
                                owningModel,
                                innerState
                            ) {
                                return true
                            }
                        }
                    }
                    if index.Assignments.TryGetValue(arraySymbol, out var assigns) {
                        for assignment in assigns {
                            if WrittenContentsMayBeNull(assignment, arraySymbol) {
                                return true
                            }
                        }
                    }
                    if index.ElementWrites.TryGetValue(arraySymbol, out var elemWrites) {
                        for write in elemWrites {
                            if this.ArrayElementWriteToSymbolMayBeNull(write, arraySymbol, owningModel, innerState) {
                                return true
                            }
                        }
                    }
                    // Element writes through aliases of a local array are indexed for the whole compilation.
                    if arraySymbol is ILocalSymbol &&
                        this
                        .GetEnvelopeCompilationIndex(innerState)
                        .ElementWrites
                        .TryGetValue(arraySymbol, out var aliasElemWrites) {
                        for entry in aliasElemWrites {
                            using let writeModelScope = this.context.UseSemanticModelFor(
                                entry.Tree,
                                this.context.Compilation
                            )
                            if this.ArrayElementWriteToSymbolMayBeNull(
                                entry.Assignment,
                                arraySymbol,
                                this.context.SemanticModel,
                                innerState
                            ) {
                                return true
                            }
                        }
                    }
                    if arraySymbol is IFieldSymbol && object.ReferenceEquals(scopeOwner, this.context.Compilation) {
                        return this.ArrayMemberReceivesNullableWriteInCompilation(arraySymbol, innerState)
                    }
                    return false
                },
                arrayElement: true
            )
        }

        // Issue #5964: the origin of a foreach variable: an element of its sequence. Without
        // `elementContents`, the element itself may be null; with it, the contents of the element
        // array may be null. A variable of a deconstructing foreach and an unknown sequence stay
        // unproven. Another local has no iteration origin.
        private func IterationOriginMayBeNull(
            local ILocalSymbol,
            elementContents bool,
            state EnvelopeQueryState?
        ) bool {
            let contentType = if elementContents {
                (local.Type as IArrayTypeSymbol)?.ElementType
            } else {
                local.Type
            }
            for reference in local.DeclaringSyntaxReferences {
                let declaration = reference.GetSyntax()
                if declaration is ForEachStatementSyntax loop {
                    using let loopModel = this.context.UseSemanticModelForSymbol(loop.SyntaxTree, local)
                    if loopModel == nil {
                        return true
                    }
                    let source = this.context.SemanticModel.GetOperation(loop.Expression)
                    return if elementContents {
                        this.ElementArrayContentsMayBeNull(source, contentType, this.context.SemanticModel, state)
                    } else {
                        this.SpreadOperandHasNullableElement(source, this.context.SemanticModel, state)
                    }
                }
                if declaration.Ancestors().Any(
                    (a SyntaxNode) -> a is ForEachVariableStatementSyntax deconstructLoop &&
                        deconstructLoop.Variable.Span.Contains(declaration.Span)
                ) {
                    return this.TypeMayBeDefaultNull(contentType)
                }
            }
            return false
        }

        // Issue #5964: whether the arrays that a sequence of arrays supplies may hold null elements.
        // An array creation or a collection expression supplies its elements; another sequence is
        // unproven.
        // ponytail: a named array-of-arrays source stays unproven; resolve its writes when needed.
        private func ElementArrayContentsMayBeNull(
            source IOperation?,
            contentType ITypeSymbol?,
            model SemanticModel,
            state EnvelopeQueryState?
        ) bool {
            var current = source
            while current is IConversionOperation conversion &&
                conversion.OperatorMethod == nil &&
                !conversion.IsTryCast {
                current = conversion.Operand
            }
            switch current {
                case creation is IArrayCreationOperation {
                    // Without an initializer the element arrays are null; reading them throws.
                    return creation.Initializer != nil && this.ArrayInitializerLeaves(creation.Initializer!!).Any(
                        (element IOperation) -> this.ArrayReferenceHasNullableElement(element, model, state)
                    )
                }
                case collection is ICollectionExpressionOperation when collection.Type is IArrayTypeSymbol {
                    return collection.Elements.Any(
                        (element IOperation) -> if element is ISpreadOperation spread {
                            this.ElementArrayContentsMayBeNull(spread.Operand, contentType, model, state)
                        } else {
                            this.ArrayReferenceHasNullableElement(element, model, state)
                        }
                    )
                }
                default {
                    return this.TypeMayBeDefaultNull(contentType)
                }
            }
        }

        // Issue #5964: a spread operand is clean only when its element contents are proven.
        // Unknown sequence sources answer "may contain null" from their element type.
        private func SpreadOperandHasNullableElement(
            operand IOperation?,
            model SemanticModel,
            state EnvelopeQueryState?
        ) bool {
            var current = operand
            while current is IConversionOperation conv &&
                !conv.IsTryCast &&
                (conv.OperatorMethod == nil || this.IsTrustedFrameworkArrayViewMethod(conv.OperatorMethod)) {
                current = conv.Operand
            }
            if current == nil {
                return false
            }
            switch current {
                case cond is IConditionalOperation {
                    return this.SpreadOperandHasNullableElement(cond.WhenTrue, model, state) ||
                        this.SpreadOperandHasNullableElement(cond.WhenFalse, model, state)
                }
                case sw is ISwitchExpressionOperation {
                    return sw.Arms.Any(
                        (arm ISwitchExpressionArmOperation) -> this.SpreadOperandHasNullableElement(
                            arm.Value,
                            model,
                            state
                        )
                    )
                }
                case coal is ICoalesceOperation {
                    return this.SpreadOperandHasNullableElement(coal.Value, model, state) ||
                        this.SpreadOperandHasNullableElement(coal.WhenNull, model, state)
                }
                case ILiteralOperation {
                    return false
                }
                case IDefaultValueOperation {
                    return false
                }
                case ICollectionExpressionOperation {
                    return this.ArrayReferenceHasNullableElement(current, model, state)
                }
                case viewLocal is ILocalReferenceOperation when this.IsTrustedArrayViewType(viewLocal.Type) {
                    return this.ViewLocalContentsMayBeNull(viewLocal.Local, state)
                }
                case inv is IInvocationOperation when this.IsTrustedFrameworkArrayViewMethod(inv.TargetMethod) {
                    let sourceOp = this.ViewSourceOperand(inv)
                    return sourceOp == nil || this.SpreadOperandHasNullableElement(sourceOp, model, state)
                }
                case creation is IObjectCreationOperation {
                    return this.ObjectCreationHasNullableElement(creation, model, state)
                }
                case viewProp is IPropertyReferenceOperation when
                viewProp.Property.Name == "Span" && this.IsTrustedFrameworkMember(viewProp.Property) &&
                    this.EffectTypeName(viewProp.Property.ContainingType) is (
                    "System.Memory`1" or "System.ReadOnlyMemory`1"
                ) {
                    return viewProp.Instance == nil || this.SpreadOperandHasNullableElement(
                        viewProp.Instance,
                        model,
                        state
                    )
                }
            }
            if current.Type is IArrayTypeSymbol {
                return this.ArrayReferenceHasNullableElement(current, model, state)
            }
            switch current {
                case inv is IInvocationOperation {
                    return this.MemberReturnsNullableElements(inv.TargetMethod, current.Type, state)
                }
                case prop is IPropertyReferenceOperation {
                    return this.MemberReturnsNullableElements(prop.Property, current.Type, state)
                }
            }
            return this.SequenceElementMayBeNull(current.Type, declaredContract: false)
        }

        // Issue #5964: constructor contents and initializer additions both fill a new
        // collection. Only trusted framework constructors and Add methods have known effects.
        private func ObjectCreationHasNullableElement(
            creation IObjectCreationOperation,
            model SemanticModel,
            state EnvelopeQueryState?
        ) bool {
            if !this.IsTrustedFrameworkMember(creation.Constructor) {
                return this.SequenceElementMayBeNull(creation.Type, declaredContract: false)
            }
            // An argument of the element type is one element; a sequence argument supplies elements.
            let elementType = GetCollectionTargetElementType(creation.Type)
            for argument in creation.Arguments {
                let parameterType = argument.Parameter?.Type
                if elementType != nil && SymbolEqualityComparer.Default.Equals(parameterType, elementType) {
                    if this.OperationEnvelopeMayBeNull(argument.Value, model, state) {
                        return true
                    }
                } else if this.IsSequenceType(parameterType) && this.SpreadOperandHasNullableElement(
                    argument.Value,
                    model,
                    state
                ) {
                    return true
                }
            }
            if creation.Initializer is {} objInit {
                for initOp in objInit.Initializers {
                    if initOp is IInvocationOperation addOp {
                        if !this.IsTrustedFrameworkMember(addOp.TargetMethod) {
                            return this.SequenceElementMayBeNull(creation.Type, declaredContract: false)
                        }
                        for addArgument in addOp.Arguments {
                            if this.OperationEnvelopeMayBeNull(addArgument.Value, model, state) {
                                return true
                            }
                        }
                    } else if this.OperationEnvelopeMayBeNull(initOp, model, state) {
                        return true
                    }
                }
            }
            return false
        }

        // Issue #5964: a source member proves element contents through its returned
        // expressions. An external member keeps its declared element contract (ADR-0186).
        private func MemberReturnsNullableElements(member ISymbol, type ITypeSymbol?, state EnvelopeQueryState?) bool {
            if !ObliviousNullabilityAnalyzer.TryGetSourceMember(
                this.context.Compilation,
                member.OriginalDefinition,
                out var owner,
                out var source
            ) ||
                source == nil ||
                !object.ReferenceEquals(owner, this.context.Compilation) {
                return this.SequenceElementMayBeNull(type, declaredContract: true)
            }
            // Returned expressions prove contents only for one fixed body. An override can
            // return other contents, and a non-array backing store can change after it is set.
            if HasOpenDispatch(source) ||
                (
                type is not IArrayTypeSymbol &&
                    source is IPropertySymbol storedProperty &&
                    storedProperty
                    .ContainingType
                    .GetMembers()
                    .OfType[IFieldSymbol]()
                    .Any(
                    (backing IFieldSymbol) -> SymbolEqualityComparer.Default.Equals(
                        backing.AssociatedSymbol,
                        storedProperty
                    )
                )
            ) {
                return this.SequenceElementMayBeNull(type, declaredContract: false)
            }
            return this.EvaluateIntrinsicEnvelopeSymbol(
                source,
                state,
                (innerState EnvelopeQueryState) -> {
                    var sawReturn = false
                    let parts IEnumerable[ISymbol] = switch source {
                        case sourceMethod is IMethodSymbol: EnumerateMethodParts(sourceMethod)
                        case sourceProperty is IPropertySymbol: EnumeratePropertyParts(sourceProperty)
                        default: Enumerable.Empty[ISymbol]()
                    }
                    for part in parts {
                        for reference in part.DeclaringSyntaxReferences {
                            let syntax = reference.GetSyntax()
                            using let modelScope = this.context.UseSemanticModelForSymbol(syntax.SyntaxTree, part)
                            if modelScope == nil {
                                continue
                            }
                            let owningModel = this.context.SemanticModel
                            let returned IEnumerable[ExpressionSyntax]? = switch syntax {
                                case decl is MethodDeclarationSyntax when !IsIteratorBody(decl, owner!!):
                                EnumerateOwnReturnExpressions(decl.ExpressionBody?.Expression, decl.Body)
                                case localDecl is LocalFunctionStatementSyntax: EnumerateOwnReturnExpressions(
                                    localDecl.ExpressionBody?.Expression,
                                    localDecl.Body
                                )
                                case propDecl is PropertyDeclarationSyntax: EnumerateOwnPropertyReturnExpressions(
                                    propDecl.ExpressionBody?.Expression,
                                    propDecl.AccessorList,
                                    propDecl.Initializer
                                )
                                case indexerDecl is IndexerDeclarationSyntax: EnumerateOwnPropertyReturnExpressions(
                                    indexerDecl.ExpressionBody?.Expression,
                                    indexerDecl.AccessorList,
                                    nil
                                )
                                default: default(IEnumerable[ExpressionSyntax]?)
                            }
                            if returned == nil {
                                return this.SequenceElementMayBeNull(type, declaredContract: false)
                            }
                            for expr in returned {
                                sawReturn = true
                                if this.SpreadOperandHasNullableElement(
                                    GetEnvelopeExpressionOperation(expr, owningModel),
                                    owningModel,
                                    innerState
                                ) {
                                    return true
                                }
                            }
                        }
                    }
                    if source is IPropertySymbol sourceProperty && type is IArrayTypeSymbol {
                        return this.ArrayMemberReceivesNullableWriteInCompilation(sourceProperty, innerState)
                    }
                    return !sawReturn && this.SequenceElementMayBeNull(type, declaredContract: false)
                },
                arrayElement: true
            )
        }

        // Issue #5964: C# binds a virtual call to the least-overridden member, so its
        // declaration body does not decide the runtime callee.
        private func HasOpenDispatch(symbol ISymbol) bool -> !symbol.IsStatic &&
            (
            symbol.IsVirtual ||
                symbol.IsAbstract ||
                symbol.IsOverride ||
                symbol.ContainingType?.TypeKind == TypeKind.Interface
        )

        private func IsSequenceType(type ITypeSymbol?) bool -> type != nil &&
            type.SpecialType != SpecialType.System_String &&
            GetCollectionTargetElementType(type) != nil

        // A declared contract trusts non-annotated elements (ADR-0186). An unknown
        // source trusts only stated non-null elements.
        // A type without an element type proves no contents, even through a declared contract.
        private func SequenceElementMayBeNull(type ITypeSymbol?, declaredContract bool) bool {
            let elementType = GetCollectionTargetElementType(type)
            if elementType == nil {
                return true
            }
            if IsNullableValueType(elementType) ||
                elementType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated {
                return true
            }
            return !declaredContract &&
                elementType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.None &&
                this.TypeMayBeDefaultNull(elementType)
        }

        private func ArrayMemberReceivesNullableWriteInCompilation(arrayMember ISymbol, state EnvelopeQueryState) bool {
            let compilationIndex = this.GetEnvelopeCompilationIndex(state)
            let canonical = arrayMember.OriginalDefinition
            if compilationIndex.ByRefFieldWrites.Contains(canonical) || compilationIndex.ArrayContentEscapes.Contains(
                canonical
            ) {
                return true
            }
            let compWrites = compilationIndex.Writes
            let compElemWrites = compilationIndex.ElementWrites
            if compElemWrites.TryGetValue(canonical, out var elemEntries) {
                for entry in elemEntries {
                    using let writeModelScope = this.context.UseSemanticModelFor(entry.Tree, this.context.Compilation)
                    let writeModel = this.context.SemanticModel
                    if this.ArrayElementWriteToSymbolMayBeNull(entry.Assignment, canonical, writeModel, state) {
                        return true
                    }
                }
            }
            if compWrites.TryGetValue(canonical, out var wholeEntries) {
                for entry in wholeEntries {
                    using let writeModelScope = this.context.UseSemanticModelFor(entry.Tree, this.context.Compilation)
                    let writeModel = this.context.SemanticModel
                    if this.ArrayReferenceHasNullableElement(
                        writeModel.GetOperation(entry.Assignment),
                        writeModel,
                        state
                    ) {
                        return true
                    }
                }
            }
            return false
        }

        // Shared projected-result nullability query for both `await expr` and
        // synchronous `expr.GetAwaiter().GetResult()` (including `.ConfigureAwait(...)`).
        // Preserves `Nullable<T>` boxing semantics alongside reference awaited taint (#5964).
        private func AwaitedResultMayBeNull(
            resultType ITypeSymbol?,
            awaitedTask ExpressionSyntax?,
            operation IOperation,
            model SemanticModel
        ) bool {
            if IsNullableValueType(resultType) ||
                resultType?.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated ||
                ObliviousNullabilityAnalyzer.IsDirectlyNullable(operation, model, respectNullGuards: true) {
                return true
            }
            return awaitedTask != nil && ObliviousNullabilityAnalyzer.AwaitedExpressionResultIsNullable(
                model.Compilation as CSharpCompilation ?? this.context.Compilation,
                awaitedTask,
                model,
                this.context.SiblingCompilations
            )
        }

        private func IsProvenNonNullLeafRead(expression ExpressionSyntax, model SemanticModel) bool {
            if ObliviousNullabilityAnalyzer.IsNullGuardDominatedRead(expression, model) ||
                IsNullableHasValueGuardDominatedRead(expression, model) {
                return true
            }
            return model.SyntaxTree == this.context.SemanticModel.SyntaxTree &&
                (this.state.CurrentBodyScope == nil || this.state.CurrentBodyScope?.SyntaxTree == model.SyntaxTree) &&
                this.IsGSharpFlowNarrowedLocal(
                expression,
                requireRoslynFlowNotNull: false,
                requireRuntimeNonNullProof: true
            )
        }

        private func EvaluateIntrinsicEnvelopeSymbol(
            symbol ISymbol,
            queryState EnvelopeQueryState?,
            evaluate((EnvelopeQueryState) -> bool),
            arrayElement bool = false
        ) bool {
            let state = queryState ?? EnvelopeQueryState()
            let key = (Symbol: symbol, ArrayElement: arrayElement)
            if state.Completed.TryGetValue(key, out var cached) {
                return cached
            }
            if state.ActiveDepth.TryGetValue(key, out var hitDepth) {
                if hitDepth < state.CutoffDepth {
                    state.CutoffDepth = hitDepth
                }
                return false
            }
            CompilationMeasurements.Count("translation.cross_project_envelope_symbol_scans")
            let myDepth = state.ActiveDepth.Count
            let savedCutoff = state.CutoffDepth
            state.CutoffDepth = int32.MaxValue
            state.ActiveDepth.Add(key, myDepth)
            var result = false
            try {
                result = evaluate(state)
            } finally {
                state.ActiveDepth.Remove(key)
                let subtreeCutoff = state.CutoffDepth
                state.CutoffDepth = if subtreeCutoff < myDepth {
                    Math.Min(savedCutoff, subtreeCutoff)
                } else {
                    savedCutoff
                }
                if result || subtreeCutoff >= myDepth {
                    state.Completed[key] = result
                }
            }
            return result
        }

        // Issue #5964: the framework `Result` payload property of `Task<T>` or `ValueTask<T>`, by metadata identity.
        private func IsTrustedTaskResultProperty(property IPropertySymbol, compilation Compilation) bool {
            if !this.IsTrustedFrameworkMember(property) {
                return false
            }
            for metadataName in[]string{"System.Threading.Tasks.Task`1", "System.Threading.Tasks.ValueTask`1"} {
                if compilation
                    .GetTypeByMetadataName(metadataName)
                    ?.GetMembers("Result")
                    .FirstOrDefault() is {} result &&
                    SymbolEqualityComparer.Default.Equals(result, property.OriginalDefinition) {
                    return true
                }
            }
            return false
        }

        // Issue #5964: one call-result query for invocations and user-defined operators. A source
        // callee of this compilation that returns a formal returns the actual of this call.
        private func CallResultMayBeNull(
            callee IMethodSymbol,
            actuals[]IOperation?,
            model SemanticModel,
            state EnvelopeQueryState?
        ) bool -> this.BoundActualsMayBeNull(callee, actuals, model, state) || this.MethodSymbolReturnsNullableEnvelope(
            callee,
            state
        )

        private func BoundActualsMayBeNull(
            callee IMethodSymbol,
            actuals[]IOperation?,
            model SemanticModel,
            state EnvelopeQueryState?
        ) bool {
            let memo = state?.ReturnedValueFormals ??
                Dictionary[ISymbol, HashSet[int32]](SymbolEqualityComparer.Default)
            for ordinal in this.ReturnedValueFormalOrdinals(callee, memo) {
                if ordinal < actuals.Length && this.OperationEnvelopeMayBeNull(actuals[ordinal], model, state) {
                    return true
                }
            }
            return false
        }

        // Issue #5964: the formals that a fixed source body of this compilation returns, also through
        // nested calls that return their own formals. Open dispatch keeps the declared contract.
        // The summaries are the least fixed point over the reachable source calls. Sets only grow,
        // so the visit order does not change the result. Only converged summaries enter the memo.
        private func ReturnedValueFormalOrdinals(
            callee IMethodSymbol,
            memo Dictionary[ISymbol, HashSet[int32]]
        ) HashSet[int32] {
            let Canonical = (method IMethodSymbol) -> (method.PartialImplementationPart ?? method).OriginalDefinition
            let root = Canonical(callee)
            if memo.TryGetValue(root, out var cached) {
                return cached
            }
            let summaries = Dictionary[ISymbol, HashSet[int32]](SymbolEqualityComparer.Default)
            let pendingMethods = List[IMethodSymbol]()
            var discovered = false
            let Lookup = (method IMethodSymbol) -> {
                let key = Canonical(method)
                if memo.TryGetValue(key, out var converged) {
                    return converged
                }
                if !summaries.TryGetValue(key, out var partial) {
                    partial = HashSet[int32]()
                    summaries.Add(key, partial)
                    pendingMethods.Add(key)
                    discovered = true
                }
                return partial
            }
            let Summarize = (canonical IMethodSymbol, ordinals HashSet[int32]) -> {
                var grew = false
                if HasOpenDispatch(canonical) || canonical.Parameters.IsEmpty {
                    return false
                }
                // A returned local returns each value that the scope write index records for it. A
                // write that the index cannot pair can hold any formal whose type converts to the
                // local's type. A foreach variable holds an element, not a formal value. A pattern
                // variable starts with its input when the pattern matches null, and otherwise starts
                // non-null; later writes still apply.
                let AddAllFormals = (local ILocalSymbol) -> {
                    let conversionOwner = this.context.Compilation
                    for formalParameter in canonical.Parameters {
                        if conversionOwner.ClassifyConversion(formalParameter.Type, local.Type).Exists && ordinals.Add(
                            formalParameter.Ordinal
                        ) {
                            grew = true
                        }
                    }
                }
                let AddLocalWrites = (local ILocalSymbol, pending Queue[IOperation?], localModel SemanticModel) -> {
                    if local.DeclaringSyntaxReferences.Any(
                        (r SyntaxReference) -> r.GetSyntax() is ForEachStatementSyntax
                    ) {
                        return
                    }
                    let declaringPattern = this.DeclaringPatternOf(local, localModel)
                    let patternBound = declaringPattern != nil
                    if declaringPattern is IDeclarationPatternOperation{MatchesNull: true} {
                        if this.PatternInputOf(declaringPattern, allowNested: false) is {} patternInput {
                            pending.Enqueue(patternInput)
                        } else {
                            AddAllFormals(local)
                        }
                    }
                    let scope_ = this.GetNullabilityScope(local)
                    if scope_ == nil {
                        AddAllFormals(local)
                        return
                    }
                    let index = this.GetOrBuildScopeWriteIndex(scope_, this.context.Compilation, nil)
                    using let scopeModel = this.context.UseSemanticModelFor(scope_.SyntaxTree, this.context.Compilation)
                    let writeModel = this.context.SemanticModel
                    let localKey = local.OriginalDefinition
                    var known = patternBound
                    if index.ByRefWrites.Contains(localKey) || EnumerateScopeRefAliases(
                        index.RefAliases,
                        localKey
                    ).Any() {
                        AddAllFormals(local)
                        return
                    }
                    if index.Initializers.TryGetValue(localKey, out var inits) {
                        for declarator in inits {
                            known = true
                            pending.Enqueue(GetEnvelopeExpressionOperation(declarator.Initializer!!.Value, writeModel))
                        }
                    }
                    if index.Assignments.TryGetValue(localKey, out var writes) {
                        for write in writes {
                            known = true
                            switch writeModel.GetOperation(write) {
                                case deconstruct is IDeconstructionAssignmentOperation {
                                    this.ForEachDeconstructionPair(
                                        deconstruct.Target,
                                        deconstruct.Value,
                                        (elemTarget IOperation, elemValue IOperation?, elemType ITypeSymbol?) -> {
                                            if this.DeconstructionElementMatchesSymbol(
                                                elemTarget,
                                                localKey,
                                                ownReceiverOnly: false
                                            ) {
                                                if elemValue != nil {
                                                    pending.Enqueue(elemValue)
                                                } else {
                                                    AddAllFormals(local)
                                                }
                                            }
                                        }
                                    )
                                }
                                case simple is ISimpleAssignmentOperation {
                                    pending.Enqueue(simple.Value)
                                }
                                case coalesce is ICoalesceAssignmentOperation {
                                    pending.Enqueue(coalesce.Value)
                                }
                                default {
                                    AddAllFormals(local)
                                }
                            }
                        }
                    }
                    if !known {
                        AddAllFormals(local)
                    }
                }
                let AddReturnedFormals = (returned IOperation?, body SyntaxNode, bodyModel SemanticModel) -> {
                    let pending = Queue[IOperation?]()
                    let visitedLocals = HashSet[ISymbol](SymbolEqualityComparer.Default)
                    let inlinedLocalFunctions = HashSet[ISymbol](SymbolEqualityComparer.Default)
                    pending.Enqueue(returned)
                    while pending.Count != 0 {
                        for src in EnumerateEnvelopeOperandSymbols(
                            pending.Dequeue(),
                            valueResult: true,
                            onInvocation: (nested IOperation) -> {
                                if CallTarget(nested) is {} nestedCallee {
                                    // A local function can return a captured formal of this method, so
                                    // its returned values join this summary.
                                    if nestedCallee.MethodKind == MethodKind.LocalFunction && inlinedLocalFunctions.Add(
                                        nestedCallee.OriginalDefinition
                                    ) {
                                        for localReturned in this.LocalFunctionReturnedOperations(nestedCallee) {
                                            pending.Enqueue(localReturned)
                                        }
                                    }
                                    let nestedActuals = CallActuals(nested)
                                    for nestedOrdinal in Lookup(nestedCallee).ToList() {
                                        if nestedOrdinal < nestedActuals.Length {
                                            pending.Enqueue(nestedActuals[nestedOrdinal])
                                        }
                                    }
                                }
                            },
                            onIndexer: (access IPropertyReferenceOperation) -> {
                                if access.Property.GetMethod is {} accessGetter {
                                    for nestedOrdinal in Lookup(accessGetter).ToList() {
                                        for argument in access.Arguments {
                                            if argument.Parameter?.Ordinal == nestedOrdinal {
                                                pending.Enqueue(argument.Value)
                                            }
                                        }
                                    }
                                }
                            }
                        ) {
                            if src is IParameterSymbol formal &&
                                (
                                SymbolEqualityComparer.Default.Equals(
                                    formal.ContainingSymbol.OriginalDefinition,
                                    canonical
                                ) ||
                                    SymbolEqualityComparer.Default.Equals(
                                    formal.ContainingSymbol.OriginalDefinition,
                                    canonical.AssociatedSymbol?.OriginalDefinition
                                )
                            ) {
                                if ordinals.Add(formal.Ordinal) {
                                    grew = true
                                }
                            } else if src is ILocalSymbol returnedLocal && visitedLocals.Add(returnedLocal) {
                                AddLocalWrites(returnedLocal, pending, bodyModel)
                            }
                        }
                    }
                }
                for reference in canonical.DeclaringSyntaxReferences {
                    let syntax = reference.GetSyntax()
                    let owner = this.context.SourceCompilation(canonical)
                    if owner == nil || !object.ReferenceEquals(owner, this.context.Compilation) {
                        continue
                    }
                    using let modelScope = this.context.UseSemanticModelForSymbol(syntax.SyntaxTree, canonical)
                    if modelScope == nil {
                        continue
                    }
                    let bodyModel = this.context.SemanticModel
                    let body SyntaxNode? = switch syntax {
                        case accessor is AccessorDeclarationSyntax: cast[SyntaxNode?](accessor.Body) ??
                            accessor.ExpressionBody
                        case arrowBody is ArrowExpressionClauseSyntax: arrowBody
                        case indexer is IndexerDeclarationSyntax: indexer.ExpressionBody
                        case method is BaseMethodDeclarationSyntax: cast[SyntaxNode?](method.Body) ??
                            method.ExpressionBody
                        case localFunc is LocalFunctionStatementSyntax: cast[SyntaxNode?](localFunc.Body) ??
                            localFunc.ExpressionBody
                        default: default(SyntaxNode?)
                    }
                    if body is ArrowExpressionClauseSyntax arrow {
                        AddReturnedFormals(
                            GetEnvelopeExpressionOperation(arrow.Expression, bodyModel),
                            arrow,
                            bodyModel
                        )
                    } else if body != nil {
                        for node in body.DescendantNodes(
                            (n SyntaxNode) -> n is not(
                                AnonymousFunctionExpressionSyntax or LocalFunctionStatementSyntax
                            )
                        ) {
                            if node is ReturnStatementSyntax{Expression: {} returnedExpr} {
                                AddReturnedFormals(
                                    GetEnvelopeExpressionOperation(returnedExpr, bodyModel),
                                    body,
                                    bodyModel
                                )
                            }
                        }
                    }
                }
                return grew
            }
            Lookup(root)
            var changed = true
            while changed {
                changed = false
                discovered = false
                for var i = 0; i < pendingMethods.Count; i++ {
                    let method = pendingMethods[i]
                    if Summarize(method, summaries[method]) {
                        changed = true
                    }
                }
                changed = changed || discovered
            }
            for entry in summaries {
                memo[entry.Key] = entry.Value
            }
            return memo[root]
        }

        private func MethodSymbolReturnsNullableEnvelope(method IMethodSymbol, state EnvelopeQueryState?) bool {
            if ObliviousNullabilityAnalyzer.TryGetSourceMember(
                this.context.Compilation,
                method.OriginalDefinition,
                out var owner,
                out var source
            ) &&
                source is IMethodSymbol sourceMethod {
                if !object.ReferenceEquals(owner, this.context.Compilation) {
                    if IsNullableValueType(method.ReturnType) ||
                        (
                        sourceMethod.ReturnType is ITypeParameterSymbol &&
                            method.ReturnType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated
                    ) {
                        return true
                    }
                    return this.ProducerMemberEmitsNullableContract(owner!!, sourceMethod)
                }
                if sourceMethod.IsAsync && IsTaskReferenceEnvelope(sourceMethod.ReturnType) {
                    return false
                }
                if method.ReturnType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated ||
                    ObliviousNullabilityAnalyzer.ReturnContractIsNullable(this.context.Compilation, method) {
                    return true
                }
                if !sourceMethod.IsAsync && !ObliviousNullabilityAnalyzer.IsReferenceReturnEnvelope(sourceMethod) &&
                    this.ShouldPromoteToNullableReference(sourceMethod) {
                    return true
                }
                if sourceMethod.IsAsync {
                    return false
                }
                return this.EvaluateIntrinsicEnvelopeSymbol(
                    sourceMethod,
                    state,
                    (innerState EnvelopeQueryState) -> {
                        for part in EnumerateMethodParts(sourceMethod) {
                            for reference in part.DeclaringSyntaxReferences {
                                let syntax = reference.GetSyntax()
                                using let modelScope = this.context.UseSemanticModelForSymbol(syntax.SyntaxTree, part)
                                if modelScope == nil {
                                    continue
                                }
                                let owningModel = this.context.SemanticModel
                                let returned IEnumerable[ExpressionSyntax]? = switch syntax {
                                    case decl is MethodDeclarationSyntax when !IsIteratorBody(decl, owner!!):
                                    EnumerateOwnReturnExpressions(decl.ExpressionBody?.Expression, decl.Body)
                                    case localDecl is LocalFunctionStatementSyntax: EnumerateOwnReturnExpressions(
                                        localDecl.ExpressionBody?.Expression,
                                        localDecl.Body
                                    )
                                    case convDecl is ConversionOperatorDeclarationSyntax: EnumerateOwnReturnExpressions(
                                        convDecl.ExpressionBody?.Expression,
                                        convDecl.Body
                                    )
                                    case opDecl is OperatorDeclarationSyntax: EnumerateOwnReturnExpressions(
                                        opDecl.ExpressionBody?.Expression,
                                        opDecl.Body
                                    )
                                    default: default(IEnumerable[ExpressionSyntax]?)
                                }
                                if returned == nil {
                                    continue
                                }
                                for expr in returned {
                                    if this.ExpressionEnvelopeMayBeNull(expr, owningModel, innerState) {
                                        return true
                                    }
                                }
                            }
                        }
                        return false
                    }
                )
            }
            if method.IsAsync && IsTaskReferenceEnvelope(method.ReturnType) {
                return false
            }
            return IsNullableValueType(method.ReturnType) ||
                method.ReturnType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated ||
                ObliviousNullabilityAnalyzer.ReturnContractIsNullable(this.context.Compilation, method) ||
                ObliviousNullabilityAnalyzer.IsImportedStatedNullablePosition(method, this.context.Compilation)
        }

        private func PropertyOrIndexerReturnsNullableEnvelope(
            property IPropertySymbol,
            state EnvelopeQueryState?
        ) bool {
            let canonical = property.OriginalDefinition
            if ObliviousNullabilityAnalyzer.TryGetSourceMember(
                this.context.Compilation,
                canonical,
                out var owner,
                out var source
            ) &&
                source is IPropertySymbol sourceProperty {
                if !object.ReferenceEquals(owner, this.context.Compilation) {
                    if IsNullableValueType(property.Type) ||
                        (
                        sourceProperty.Type is ITypeParameterSymbol &&
                            property.Type.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated
                    ) {
                        return true
                    }
                    return this.ProducerMemberEmitsNullableContract(owner!!, sourceProperty)
                }
                if property.Type.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated ||
                    canonical.Type.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated ||
                    CarriesDirectMaybeNullContract(canonical) ||
                    ObliviousNullabilityAnalyzer.ValueContractIsPromoted(this.context.Compilation, canonical) ||
                    ObliviousNullabilityAnalyzer.HasAllowNullWriteContract(canonical) {
                    return true
                }
                return this.EvaluateIntrinsicEnvelopeSymbol(
                    sourceProperty,
                    state,
                    (innerState EnvelopeQueryState) -> {
                        for part in EnumeratePropertyParts(sourceProperty) {
                            for reference in part.DeclaringSyntaxReferences {
                                let syntax = reference.GetSyntax()
                                using let modelScope = this.context.UseSemanticModelForSymbol(syntax.SyntaxTree, part)
                                if modelScope == nil {
                                    continue
                                }
                                let owningModel = this.context.SemanticModel
                                let returned IEnumerable[ExpressionSyntax]? = switch syntax {
                                    case propDecl is PropertyDeclarationSyntax: EnumerateOwnPropertyReturnExpressions(
                                        propDecl.ExpressionBody?.Expression,
                                        propDecl.AccessorList,
                                        propDecl.Initializer
                                    )
                                    case indexerDecl is IndexerDeclarationSyntax: EnumerateOwnPropertyReturnExpressions(
                                        indexerDecl.ExpressionBody?.Expression,
                                        indexerDecl.AccessorList,
                                        nil
                                    )
                                    case paramDecl is ParameterSyntax when paramDecl.Default != nil: []ExpressionSyntax{
                                        paramDecl.Default!!.Value
                                    }
                                    default: default(IEnumerable[ExpressionSyntax]?)
                                }
                                if returned == nil {
                                    continue
                                }
                                for expr in returned {
                                    if this.ExpressionEnvelopeMayBeNull(expr, owningModel, innerState) {
                                        return true
                                    }
                                }
                            }
                        }
                        return this.MemberMayObserveClrDefaultNull(sourceProperty, innerState) ||
                            this.MemberReceivesNullableWriteInCompilation(sourceProperty, innerState)
                    }
                )
            }
            return IsNullableValueType(property.Type) ||
                property.Type.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated ||
                ObliviousNullabilityAnalyzer.IsImportedStatedNullablePosition(property, this.context.Compilation)
        }

        private func StorageSymbolReceivesNullableEnvelope(storage ISymbol, state EnvelopeQueryState?) bool {
            let canonical = storage.OriginalDefinition
            if canonical is IFieldSymbol && ObliviousNullabilityAnalyzer.TryGetSourceMember(
                this.context.Compilation,
                canonical,
                out var owner,
                out var source
            ) &&
                !object.ReferenceEquals(owner, this.context.Compilation) {
                let storageType = ObliviousNullabilityAnalyzer.SymbolDeclaredType(storage)
                if IsNullableValueType(storageType) ||
                    (
                    source != nil && ObliviousNullabilityAnalyzer.SymbolDeclaredType(source) is ITypeParameterSymbol &&
                        storageType?.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated
                ) {
                    return true
                }
                return source != nil && this.ProducerMemberEmitsNullableContract(owner!!, source)
            }
            let constructedType = ObliviousNullabilityAnalyzer.SymbolDeclaredType(storage)
            let declaredType = ObliviousNullabilityAnalyzer.SymbolDeclaredType(canonical)
            let inspectOwnLocalWrites = canonical is ILocalSymbol &&
                (IsInferredVarLocal(canonical) || IsNullableValueType(constructedType))
            if (
                !inspectOwnLocalWrites &&
                    (
                    constructedType?.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated ||
                        declaredType?.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated
                )
            ) ||
                (
                (
                    canonical is IParameterSymbol ||
                        (canonical is IFieldSymbol && canonical.DeclaringSyntaxReferences.IsDefaultOrEmpty)
                ) &&
                    IsNullableValueType(constructedType)
            ) ||
                ObliviousNullabilityAnalyzer.ValueContractIsPromoted(this.context.Compilation, canonical) ||
                ObliviousNullabilityAnalyzer.HasAllowNullWriteContract(canonical) ||
                ObliviousNullabilityAnalyzer.IsImportedStatedNullablePosition(storage, this.context.Compilation) {
                return true
            }
            return this.EvaluateIntrinsicEnvelopeSymbol(
                canonical,
                state,
                (innerState EnvelopeQueryState) -> {
                    if canonical is IFieldSymbol field {
                        if field.IsImplicitlyDeclared && field.AssociatedSymbol is IPropertySymbol associatedProperty {
                            for part in EnumeratePropertyParts(associatedProperty) {
                                for reference in part.DeclaringSyntaxReferences {
                                    let syntax = reference.GetSyntax()
                                    using let modelScope = this.context.UseSemanticModelForSymbol(
                                        syntax.SyntaxTree,
                                        part
                                    )
                                    if modelScope != nil &&
                                        syntax is PropertyDeclarationSyntax{Initializer: {} propInit} &&
                                        this.ExpressionEnvelopeMayBeNull(
                                        propInit.Value,
                                        this.context.SemanticModel,
                                        innerState
                                    ) {
                                        return true
                                    }
                                }
                            }
                        }
                        for reference in field.DeclaringSyntaxReferences {
                            let syntax = reference.GetSyntax()
                            using let modelScope = this.context.UseSemanticModelForSymbol(syntax.SyntaxTree, field)
                            if modelScope != nil &&
                                syntax is VariableDeclaratorSyntax{Initializer: {} initializer} &&
                                this.ExpressionEnvelopeMayBeNull(
                                initializer.Value,
                                this.context.SemanticModel,
                                innerState
                            ) {
                                return true
                            }
                        }
                        return this.MemberMayObserveClrDefaultNull(field, innerState) ||
                            this.MemberReceivesNullableWriteInCompilation(field, innerState)
                    }
                    if canonical is IParameterSymbol parameterSymbol {
                        let effectiveDefault = EffectiveDefaultParameter(parameterSymbol)
                        var checkedDefaultSyntax = false
                        for reference in effectiveDefault.DeclaringSyntaxReferences {
                            let syntax = reference.GetSyntax()
                            let paramOwner = this.context.SourceCompilation(effectiveDefault.ContainingSymbol)
                            if paramOwner != nil && paramOwner.ContainsSyntaxTree(syntax.SyntaxTree) &&
                                syntax is ParameterSyntax{Default: {} defaultClause} {
                                checkedDefaultSyntax = true
                                using let paramModelScope = this.context.UseSemanticModelFor(
                                    syntax.SyntaxTree,
                                    paramOwner
                                )
                                if this.ExpressionEnvelopeMayBeNull(
                                    defaultClause.Value,
                                    this.context.SemanticModel,
                                    innerState
                                ) {
                                    return true
                                }
                            }
                        }
                        if !checkedDefaultSyntax &&
                            effectiveDefault.HasExplicitDefaultValue &&
                            effectiveDefault.ExplicitDefaultValue == nil &&
                            (
                            effectiveDefault.Type.IsReferenceType ||
                                IsNullableValueType(effectiveDefault.Type) ||
                                (
                                effectiveDefault.Type is ITypeParameterSymbol typeParam &&
                                    !typeParam.HasValueTypeConstraint &&
                                    !typeParam.HasUnmanagedTypeConstraint
                            )
                        ) {
                            return true
                        }
                    }
                    // A foreach variable starts with the elements of its sequence (#5964). A `ref`
                    // iteration variable can also receive writes, so the scope writes below still apply.
                    if canonical is ILocalSymbol loopLocal && this.IterationOriginMayBeNull(
                        loopLocal,
                        elementContents: false,
                        innerState
                    ) {
                        return true
                    }
                    // A pattern variable starts with its matched input when the pattern matches null, and
                    // otherwise starts non-null. Later writes still apply below.
                    if canonical is ILocalSymbol patternLocal &&
                        patternLocal.DeclaringSyntaxReferences.FirstOrDefault() is {} patternRef {
                        using let patternScope = this.context.UseSemanticModelForSymbol(
                            patternRef.SyntaxTree,
                            patternLocal
                        )
                        if patternScope != nil && this.DeclaringPatternOf(
                            patternLocal,
                            this.context.SemanticModel
                        ) is IDeclarationPatternOperation{MatchesNull: true} varPattern {
                            let patternInput = this.PatternInputOf(varPattern, allowNested: false)
                            if patternInput == nil || this.OperationEnvelopeMayBeNull(
                                patternInput,
                                this.context.SemanticModel,
                                innerState
                            ) {
                                return true
                            }
                        }
                    }
                    let scope_ = this.GetNullabilityScope(canonical)
                    if scope_ == nil {
                        return false
                    }
                    let scopeOwner = this.context.SourceCompilation(canonical) ??
                        (
                        if canonical.ContainingSymbol != nil {
                            this.context.SourceCompilation(canonical.ContainingSymbol)
                        } else {
                            default(CSharpCompilation?)
                        }
                    )
                    if scopeOwner == nil || !scopeOwner.ContainsSyntaxTree(scope_.SyntaxTree) {
                        return false
                    }
                    let index = this.GetOrBuildScopeWriteIndex(scope_, scopeOwner, innerState)
                    using let scopeModel = this.context.UseSemanticModelFor(scope_.SyntaxTree, scopeOwner)
                    let owningModel = this.context.SemanticModel
                    if index.ByRefWrites.Contains(canonical) {
                        return true
                    }
                    if index.Initializers.TryGetValue(canonical, out var inits) {
                        for declarator in inits {
                            if this.ExpressionEnvelopeMayBeNull(
                                declarator.Initializer!!.Value,
                                owningModel,
                                innerState
                            ) {
                                return true
                            }
                        }
                    }
                    if index.Assignments.TryGetValue(canonical, out var assigns) {
                        for assignment in assigns {
                            if this.AssignmentWriteToSymbolMayBeNull(assignment, canonical, owningModel, innerState) {
                                return true
                            }
                        }
                    }
                    for alias in EnumerateScopeRefAliases(index.RefAliases, canonical) {
                        if index.ByRefWrites.Contains(alias) {
                            return true
                        }
                        if index.Assignments.TryGetValue(alias, out var aliasAssigns) {
                            for assignment in aliasAssigns {
                                if this.AssignmentWriteToSymbolMayBeNull(assignment, alias, owningModel, innerState) {
                                    return true
                                }
                            }
                        }
                    }
                    return false
                }
            )
        }

        private func EnumerateDeconstructionTargetSymbols(target IOperation?) sequence[
            (Symbol ISymbol, IsArrayElement bool)
        ] {
            if target == nil {
                yield break
            }
            var current = target
            while current is IConversionOperation conv && conv.OperatorMethod == nil && !conv.IsTryCast {
                current = conv.Operand
            }
            // `var (a, b)` and `(var a, var b)` declare their targets.
            if current is IDeclarationExpressionOperation declaration {
                current = declaration.Expression
            }
            switch current {
                case tuple is ITupleOperation {
                    for element in tuple.Elements {
                        for entry in this.EnumerateDeconstructionTargetSymbols(element) {
                            yield entry
                        }
                    }
                }
                case localRef is ILocalReferenceOperation {
                    yield (localRef.Local.OriginalDefinition, false)
                }
                case paramRef is IParameterReferenceOperation {
                    yield (paramRef.Parameter.OriginalDefinition, false)
                }
                case fieldRef is IFieldReferenceOperation {
                    yield (fieldRef.Field.OriginalDefinition, false)
                }
                case propRef is IPropertyReferenceOperation {
                    yield (propRef.Property.OriginalDefinition, false)
                }
                case arrayElem is IArrayElementReferenceOperation {
                    let arrSym ISymbol? = switch arrayElem.ArrayReference {
                        case lr is ILocalReferenceOperation: lr.Local.OriginalDefinition
                        case fr is IFieldReferenceOperation: fr.Field.OriginalDefinition
                        case pr is IPropertyReferenceOperation: pr.Property.OriginalDefinition
                        default: default(ISymbol?)
                    }
                    if arrSym != nil {
                        yield (arrSym, true)
                    }
                }
            }
        }

        private func DeconstructionElementMatchesSymbol(target IOperation?, symbol ISymbol, ownReceiverOnly bool) bool {
            if target == nil {
                return false
            }
            var current = target
            while current is IConversionOperation conv && conv.OperatorMethod == nil && !conv.IsTryCast {
                current = conv.Operand
            }
            let matched = switch current {
                case localRef is ILocalReferenceOperation: SymbolEqualityComparer.Default.Equals(
                    localRef.Local.OriginalDefinition,
                    symbol
                )
                case paramRef is IParameterReferenceOperation: SymbolEqualityComparer.Default.Equals(
                    paramRef.Parameter.OriginalDefinition,
                    symbol
                )
                case fieldRef is IFieldReferenceOperation: SymbolEqualityComparer.Default.Equals(
                    fieldRef.Field.OriginalDefinition,
                    symbol
                )
                case propRef is IPropertyReferenceOperation: SymbolEqualityComparer.Default.Equals(
                    propRef.Property.OriginalDefinition,
                    symbol
                )
                default: false
            }
            if !matched || !ownReceiverOnly {
                return matched
            }
            // Each closed generic type has its own static storage.
            if symbol.IsStatic {
                let usedType = switch current {
                    case fieldRef is IFieldReferenceOperation: fieldRef.Field.ContainingType
                    case propRef is IPropertyReferenceOperation: propRef.Property.ContainingType
                    default: symbol.ContainingType
                }
                return SymbolEqualityComparer.Default.Equals(usedType, symbol.ContainingType)
            }
            return switch current {
                case fieldRef is IFieldReferenceOperation: fieldRef.Instance is IInstanceReferenceOperation
                case propRef is IPropertyReferenceOperation: propRef.Instance is IInstanceReferenceOperation
                default: false
            }
        }

        private func EvaluateDeconstructionValueForTarget(
            targetElem IOperation,
            valueElem IOperation?,
            model SemanticModel,
            state EnvelopeQueryState
        ) bool {
            if valueElem == nil {
                return this.TypeMayBeDefaultNull(targetElem.Type)
            }
            if targetElem.Type is {} destType && valueElem.Type is {} srcType && !SymbolEqualityComparer.Default.Equals(
                srcType,
                destType
            ) &&
                model.Compilation is CSharpCompilation csComp {
                let conv = csComp.ClassifyConversion(srcType, destType)
                if conv.IsUserDefined && conv.MethodSymbol is {} opMethod {
                    if opMethod.Parameters.Length == 1 &&
                        !IsNullableValueType(opMethod.Parameters[0].Type) &&
                        IsNullableValueType(srcType) &&
                        this.OperationEnvelopeMayBeNull(valueElem, model, state) {
                        return true
                    }
                    return this.MethodSymbolReturnsNullableEnvelope(opMethod, state)
                }
            }
            return this.OperationEnvelopeMayBeNull(valueElem, model, state)
        }

        // Issue #5964: pairs each target element of a deconstruction with its value. A literal tuple
        // pairs by position. Any other value pairs with nil and, when known, its tuple element type.
        private func ForEachDeconstructionPair(
            targetOp IOperation,
            valueOp IOperation?,
            sink Action[IOperation, IOperation?, ITypeSymbol?]
        ) {
            var currentTarget = targetOp
            while currentTarget is IConversionOperation conv && conv.OperatorMethod == nil && !conv.IsTryCast {
                currentTarget = conv.Operand
            }
            if currentTarget is IDeclarationExpressionOperation declaration {
                currentTarget = declaration.Expression
            }
            if currentTarget is not ITupleOperation targetTuple {
                sink(currentTarget, valueOp, nil)
                return
            }
            var unwrappedValue = valueOp
            while unwrappedValue is IConversionOperation conv && conv.OperatorMethod == nil && !conv.IsTryCast {
                unwrappedValue = conv.Operand
            }
            if unwrappedValue is ITupleOperation valueTuple &&
                valueTuple.Elements.Length == targetTuple.Elements.Length {
                for var i = 0; i < targetTuple.Elements.Length; i++ {
                    this.ForEachDeconstructionPair(targetTuple.Elements[i], valueTuple.Elements[i], sink)
                }
                return
            }
            // Non-literal tuple value (variable/call) or custom Deconstruct(out ...).
            let valueTupleType = unwrappedValue?.Type as INamedTypeSymbol
            for var i = 0; i < targetTuple.Elements.Length; i++ {
                let elemTarget = targetTuple.Elements[i]
                if elemTarget is ITupleOperation {
                    this.ForEachDeconstructionPair(elemTarget, nil, sink)
                    continue
                }
                let elemType ITypeSymbol? = if valueTupleType != nil &&
                    valueTupleType.IsTupleType &&
                    i < valueTupleType.TupleElements.Length {
                    valueTupleType.TupleElements[i].Type
                } else {
                    nil
                }
                sink(elemTarget, nil, elemType)
            }
        }

        private func DeconstructionWriteToSymbolMayBeNull(
            targetOp IOperation,
            valueOp IOperation?,
            symbol ISymbol,
            model SemanticModel,
            state EnvelopeQueryState
        ) bool {
            var mayBeNull = false
            this.ForEachDeconstructionPair(
                targetOp,
                valueOp,
                (elemTarget IOperation, elemValue IOperation?, elemType ITypeSymbol?) -> {
                    if mayBeNull || !this.DeconstructionElementMatchesSymbol(
                        elemTarget,
                        symbol,
                        ownReceiverOnly: false
                    ) {
                        return
                    }
                    mayBeNull = if elemValue == nil && elemType != nil {
                        IsNullableValueType(elemType) ||
                            elemType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.Annotated ||
                            (
                            elemType.IsReferenceType &&
                                elemType.NullableAnnotation == Microsoft.CodeAnalysis.NullableAnnotation.None
                        )
                    } else {
                        this.EvaluateDeconstructionValueForTarget(elemTarget, elemValue, model, state)
                    }
                }
            )
            return mayBeNull
        }

        private func ArrayElementWriteToSymbolMayBeNull(
            assignment ExpressionSyntax,
            arraySymbol ISymbol,
            model SemanticModel,
            state EnvelopeQueryState
        ) bool {
            let op = model.GetOperation(assignment)
            if op is IIncrementOrDecrementOperation increment {
                return this.IncrementResultMayBeNull(increment, model, state)
            }
            if op is not IDeconstructionAssignmentOperation deconstruct {
                return this.OperationEnvelopeMayBeNull(op, model, state)
            }
            return this.DeconstructionArrayElementWriteMayBeNull(
                deconstruct.Target,
                deconstruct.Value,
                arraySymbol,
                model,
                state
            )
        }

        private func DeconstructionArrayElementWriteMayBeNull(
            targetOp IOperation,
            valueOp IOperation?,
            arraySymbol ISymbol,
            model SemanticModel,
            state EnvelopeQueryState
        ) bool {
            var currentTarget = targetOp
            while currentTarget is IConversionOperation conv && conv.OperatorMethod == nil && !conv.IsTryCast {
                currentTarget = conv.Operand
            }
            if currentTarget is IArrayElementReferenceOperation elemRef {
                let arrSym ISymbol? = switch elemRef.ArrayReference {
                    case lr is ILocalReferenceOperation: lr.Local.OriginalDefinition
                    case fr is IFieldReferenceOperation: fr.Field.OriginalDefinition
                    case pr is IPropertyReferenceOperation: pr.Property.OriginalDefinition
                    default: default(ISymbol?)
                }
                if arrSym != nil && SymbolEqualityComparer.Default.Equals(arrSym, arraySymbol) {
                    return this.EvaluateDeconstructionValueForTarget(elemRef, valueOp, model, state)
                }
                return false
            }
            if currentTarget is not ITupleOperation targetTuple {
                return false
            }
            var unwrappedValue = valueOp
            while unwrappedValue is IConversionOperation conv && conv.OperatorMethod == nil && !conv.IsTryCast {
                unwrappedValue = conv.Operand
            }
            if unwrappedValue is ITupleOperation valueTuple &&
                valueTuple.Elements.Length == targetTuple.Elements.Length {
                for var i = 0; i < targetTuple.Elements.Length; i++ {
                    if this.DeconstructionArrayElementWriteMayBeNull(
                        targetTuple.Elements[i],
                        valueTuple.Elements[i],
                        arraySymbol,
                        model,
                        state
                    ) {
                        return true
                    }
                }
                return false
            }
            for elem in targetTuple.Elements {
                if this.DeconstructionArrayElementWriteMayBeNull(elem, nil, arraySymbol, model, state) {
                    return true
                }
            }
            return false
        }

        // Issue #5964: the operand of an increment or decrement, which writes its operator result.
        private func IncrementOperand(node SyntaxNode) ExpressionSyntax? -> switch node {
            case prefix is PrefixUnaryExpressionSyntax when
            prefix.IsKind(SyntaxKind.PreIncrementExpression) || prefix.IsKind(SyntaxKind.PreDecrementExpression):
            prefix.Operand
            case postfix is PostfixUnaryExpressionSyntax when
            postfix.IsKind(SyntaxKind.PostIncrementExpression) || postfix.IsKind(SyntaxKind.PostDecrementExpression):
            postfix.Operand
            default: default(ExpressionSyntax?)
        }

        // The value that an increment or decrement stores is the result of its operator.
        private func IncrementResultMayBeNull(
            increment IIncrementOrDecrementOperation,
            model SemanticModel,
            state EnvelopeQueryState?
        ) bool {
            if increment.OperatorMethod != nil {
                return this.OperatorCallResultMayBeNull(increment, increment.IsLifted, model, state)
            }
            return IsNullableValueType(increment.Type) && this.OperationEnvelopeMayBeNull(
                increment.Target,
                model,
                state
            )
        }

        private func AssignmentWriteToSymbolMayBeNull(
            assignment ExpressionSyntax,
            symbol ISymbol,
            model SemanticModel,
            state EnvelopeQueryState
        ) bool {
            let op = model.GetOperation(assignment)
            if op is IIncrementOrDecrementOperation increment {
                return this.IncrementResultMayBeNull(increment, model, state)
            }
            if op is IDeconstructionAssignmentOperation deconstruct {
                return this.DeconstructionWriteToSymbolMayBeNull(
                    deconstruct.Target,
                    deconstruct.Value,
                    symbol,
                    model,
                    state
                )
            }
            return this.OperationEnvelopeMayBeNull(op, model, state)
        }

        private func GetOrBuildScopeWriteIndex(
            scope_ SyntaxNode,
            scopeOwner CSharpCompilation,
            state EnvelopeQueryState?
        ) EnvelopeScopeWriteIndex {
            if state != nil && state.ScopeIndices.TryGetValue(scope_, out var cached) {
                return cached
            }
            let scopes = EnvelopeScopeIndices.GetValue(
                scopeOwner,
                (owner Microsoft.CodeAnalysis.Compilation) -> ConditionalWeakTable[
                    SyntaxNode,
                    EnvelopeScopeWriteIndex
                ]()
            )
            let index = scopes.GetValue(
                scope_,
                (root SyntaxNode) -> this.BuildEnvelopeScopeWriteIndex(root, scopeOwner)
            )
            if state != nil {
                state.ScopeIndices[scope_] = index
            }
            return index
        }

        private func EnumerateScopeRefAliases(aliasMap Dictionary[ISymbol, List[ISymbol]], root ISymbol) sequence[
            ISymbol
        ] {
            if !aliasMap.TryGetValue(root, out var direct) {
                yield break
            }
            let visited = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let queue = Queue[ISymbol]()
            visited.Add(root)
            for alias in direct {
                if visited.Add(alias) {
                    queue.Enqueue(alias)
                }
            }
            while queue.Count != 0 {
                let current = queue.Dequeue()
                yield current
                if aliasMap.TryGetValue(current, out var nextList) {
                    for next in nextList {
                        if visited.Add(next) {
                            queue.Enqueue(next)
                        }
                    }
                }
            }
        }

        private func IsReadOnlyRefLocalInitializer(refExpr RefExpressionSyntax, model SemanticModel) bool {
            var parent SyntaxNode? = refExpr.Parent
            while parent is ParenthesizedExpressionSyntax {
                parent = parent.Parent
            }
            return parent is EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax decl} && model.GetDeclaredSymbol(
                decl
            ) is ILocalSymbol{RefKind: RefKind.RefReadOnly}
        }

        private func TryGetLocalRefAliasDestination(refExpr RefExpressionSyntax, model SemanticModel) ISymbol? {
            var node SyntaxNode = refExpr
            while node.Parent is ParenthesizedExpressionSyntax paren {
                node = paren
            }
            if node.Parent is EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax decl} && model.GetDeclaredSymbol(
                decl
            ) is ILocalSymbol{RefKind: RefKind.Ref} local {
                return local.OriginalDefinition
            }
            if node.Parent is AssignmentExpressionSyntax assign && assign.IsKind(
                SyntaxKind.SimpleAssignmentExpression
            ) &&
                assign.Right == node &&
                model.GetSymbolInfo(Unparenthesize(assign.Left))
                .Symbol is ILocalSymbol{RefKind: RefKind.Ref} assignedLocal {
                return assignedLocal.OriginalDefinition
            }
            return nil
        }

        private func ByRefArgumentMayWrite(
            argument ArgumentSyntax,
            model SemanticModel,
            visiting HashSet[IParameterSymbol]? = nil
        ) bool {
            if argument.RefKindKeyword.IsKind(SyntaxKind.None) || argument.RefKindKeyword.IsKind(SyntaxKind.InKeyword) {
                return false
            }
            if model.GetOperation(argument) is not IArgumentOperation argOp || argOp.Parameter is not{} parameter {
                return true
            }
            var callee IMethodSymbol? = nil
            var isExactDispatch = false
            switch argOp.Parent {
                case invOp is IInvocationOperation {
                    callee = invOp.TargetMethod
                    let receiverType = invOp.Instance?.Type ?? callee.ContainingType
                    isExactDispatch = callee.IsStatic ||
                        receiverType is IArrayTypeSymbol ||
                        receiverType is INamedTypeSymbol{IsSealed: true} ||
                        receiverType?.IsValueType == true
                }
                case objOp is IObjectCreationOperation {
                    callee = objOp.Constructor
                    isExactDispatch = true
                }
                default {
                    return true
                }
            }
            if callee == nil {
                return true
            }
            let unreduced = callee.ReducedFrom ?? callee
            let ordinal = if callee.ReducedFrom != nil {
                parameter.Ordinal + 1
            } else {
                parameter.Ordinal
            }
            return this.MethodMayWriteByRefParameter(unreduced, ordinal, isExactDispatch, visiting)
        }

        private func ByRefExtensionReceiverMayWrite(
            invocation InvocationExpressionSyntax,
            model SemanticModel,
            visiting HashSet[IParameterSymbol]? = nil
        ) bool {
            if model.GetOperation(invocation) is not IInvocationOperation invOp ||
                !CSharpToGSharpTranslator.ExtensionMethodWritesReceiverByRef(invOp.TargetMethod) {
                return false
            }
            let unreduced = invOp.TargetMethod.ReducedFrom ?? invOp.TargetMethod
            return this.MethodMayWriteByRefParameter(unreduced, 0, isExactDispatch: true, visiting)
        }

        private func MethodMayWriteByRefParameter(
            method IMethodSymbol,
            paramOrdinal int32,
            isExactDispatch bool,
            visiting HashSet[IParameterSymbol]?
        ) bool {
            if !isExactDispatch &&
                !method.IsStatic &&
                !method.IsSealed &&
                (
                method.IsVirtual ||
                    method.IsAbstract ||
                    method.IsOverride ||
                    method.ContainingType.TypeKind == TypeKind.Interface
            ) {
                return true
            }
            let canonical = (method.PartialImplementationPart ?? method).OriginalDefinition
            if canonical.IsAbstract ||
                canonical.IsExtern ||
                canonical.MethodKind == MethodKind.DelegateInvoke ||
                canonical.DeclaringSyntaxReferences.IsDefaultOrEmpty ||
                paramOrdinal < 0 ||
                paramOrdinal >= canonical.Parameters.Length {
                return true
            }
            let paramSymbol = canonical.Parameters[paramOrdinal].OriginalDefinition
            let activeVisiting = visiting ?? HashSet[IParameterSymbol](SymbolEqualityComparer.Default)
            if !activeVisiting.Add(paramSymbol) {
                return false
            }
            try {
                for declRef in canonical.DeclaringSyntaxReferences {
                    let syntax = declRef.GetSyntax()
                    let scanRoots = List[SyntaxNode]()
                    switch syntax {
                        case ctorDecl is ConstructorDeclarationSyntax {
                            if ctorDecl.Initializer != nil {
                                scanRoots.Add(ctorDecl.Initializer!!)
                            }
                            if ctorDecl.Body != nil {
                                scanRoots.Add(ctorDecl.Body!!)
                            } else if ctorDecl.ExpressionBody != nil {
                                scanRoots.Add(ctorDecl.ExpressionBody!!)
                            } else {
                                return true
                            }
                        }
                        case methodDecl is BaseMethodDeclarationSyntax {
                            if methodDecl.Body != nil {
                                scanRoots.Add(methodDecl.Body!!)
                            } else if methodDecl.ExpressionBody != nil {
                                scanRoots.Add(methodDecl.ExpressionBody!!)
                            } else {
                                return true
                            }
                        }
                        case localFunc is LocalFunctionStatementSyntax {
                            if localFunc.Body != nil {
                                scanRoots.Add(localFunc.Body!!)
                            } else if localFunc.ExpressionBody != nil {
                                scanRoots.Add(localFunc.ExpressionBody!!)
                            } else {
                                return true
                            }
                        }
                        default {
                            return true
                        }
                    }
                    using let modelScope = this.context.UseSemanticModelForSymbol(syntax.SyntaxTree, canonical)
                    if modelScope == nil {
                        return true
                    }
                    let bodyModel = this.context.SemanticModel
                    let tracked = HashSet[ISymbol](SymbolEqualityComparer.Default)
                    tracked.Add(paramSymbol)
                    // A ref alias can be bound after a write that a loop repeats, so the scan repeats
                    // until the alias set stops growing.
                    var aliasCount = 0
                    while aliasCount != tracked.Count {
                        aliasCount = tracked.Count
                        for scanRoot in scanRoots {
                            for node in scanRoot.DescendantNodesAndSelf() {
                                switch node {
                                    case argument is ArgumentSyntax when !argument.RefKindKeyword.IsKind(
                                        SyntaxKind.None
                                    ) &&
                                        !argument.RefKindKeyword.IsKind(SyntaxKind.InKeyword) {
                                        let argTargets = HashSet[ISymbol](SymbolEqualityComparer.Default)
                                        RecordEnvelopeByRefTargets(argument.Expression, bodyModel, argTargets, nil)
                                        var hitsTracked = false
                                        for sym in argTargets {
                                            if tracked.Contains(sym) {
                                                hitsTracked = true
                                                break
                                            }
                                        }
                                        if hitsTracked && this.ByRefArgumentMayWrite(
                                            argument,
                                            bodyModel,
                                            activeVisiting
                                        ) {
                                            return true
                                        }
                                    }
                                    case refExpr is RefExpressionSyntax {
                                        if IsReadOnlyRefLocalInitializer(refExpr, bodyModel) {
                                            continue
                                        }
                                        let refTargets = HashSet[ISymbol](SymbolEqualityComparer.Default)
                                        RecordEnvelopeByRefTargets(refExpr.Expression, bodyModel, refTargets, nil)
                                        var hitsTracked = false
                                        for sym in refTargets {
                                            if tracked.Contains(sym) {
                                                hitsTracked = true
                                                break
                                            }
                                        }
                                        if hitsTracked {
                                            if TryGetLocalRefAliasDestination(refExpr, bodyModel) is {} localAlias {
                                                tracked.Add(localAlias)
                                            } else {
                                                return true
                                            }
                                        }
                                    }
                                    case assign is AssignmentExpressionSyntax when
                                    Unparenthesize(assign.Right) is RefExpressionSyntax {
                                        // Ref reassignment rebinds an alias without writing its prior target.

                                    }
                                    case inv is InvocationExpressionSyntax{
                                        Expression: MemberAccessExpressionSyntax member
                                    } when bodyModel.GetOperation(inv) is IInvocationOperation extOp &&
                                        CSharpToGSharpTranslator.ExtensionMethodWritesReceiverByRef(
                                        extOp.TargetMethod
                                    ) {
                                        let recvTargets = HashSet[ISymbol](SymbolEqualityComparer.Default)
                                        RecordEnvelopeByRefTargets(member.Expression, bodyModel, recvTargets, nil)
                                        var hitsTracked = false
                                        for sym in recvTargets {
                                            if tracked.Contains(sym) {
                                                hitsTracked = true
                                                break
                                            }
                                        }
                                        if hitsTracked && this.ByRefExtensionReceiverMayWrite(
                                            inv,
                                            bodyModel,
                                            activeVisiting
                                        ) {
                                            return true
                                        }
                                    }
                                    default {
                                        for sym in tracked {
                                            if CSharpToGSharpTranslator.SyntaxNodeWritesSymbol(node, sym, bodyModel) {
                                                return true
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                return false
            } finally {
                activeVisiting.Remove(paramSymbol)
            }
        }

        private func BuildEnvelopeScopeWriteIndex(
            scope_ SyntaxNode,
            scopeOwner CSharpCompilation
        ) EnvelopeScopeWriteIndex {
            let index = EnvelopeScopeWriteIndex()
            let AddAliasEdge = (targetMap Dictionary[ISymbol, List[ISymbol]], target ISymbol, alias ISymbol) -> {
                if SymbolEqualityComparer.Default.Equals(target, alias) {
                    return
                }
                if !targetMap.TryGetValue(target, out var list) {
                    list = List[ISymbol]()
                    targetMap.Add(target, list)
                }
                list.Add(alias)
            }
            using let scopeModel = this.context.UseSemanticModelFor(scope_.SyntaxTree, scopeOwner)
            let owningModel = this.context.SemanticModel
            for candidate in scope_.DescendantNodes() {
                switch candidate {
                    case declarator is VariableDeclaratorSyntax when declarator.Initializer != nil {
                        CompilationMeasurements.Count("translation.cross_project_envelope_scope_node_visits")
                        if owningModel.GetDeclaredSymbol(declarator)?.OriginalDefinition is {} target {
                            if !index.Initializers.TryGetValue(target, out var list) {
                                list = List[VariableDeclaratorSyntax]()
                                index.Initializers.Add(target, list)
                            }
                            list.Add(declarator)
                        }
                    }
                    // Every assignment form writes its target; a compound write stores its operator result.
                    case assignment is AssignmentExpressionSyntax {
                        if Unparenthesize(assignment.Right) is RefExpressionSyntax {
                            continue
                        }
                        CompilationMeasurements.Count("translation.cross_project_envelope_scope_node_visits")
                        if (
                            assignment.Left is TupleExpressionSyntax || assignment.Left is DeclarationExpressionSyntax
                        ) &&
                            owningModel.GetOperation(assignment) is IDeconstructionAssignmentOperation deconstruct {
                            for entry in this.EnumerateDeconstructionTargetSymbols(deconstruct.Target) {
                                if entry.IsArrayElement {
                                    if !index.ElementWrites.TryGetValue(entry.Symbol, out var elemList) {
                                        elemList = List[ExpressionSyntax]()
                                        index.ElementWrites.Add(entry.Symbol, elemList)
                                    }
                                    elemList.Add(assignment)
                                } else {
                                    if !index.Assignments.TryGetValue(entry.Symbol, out var list) {
                                        list = List[ExpressionSyntax]()
                                        index.Assignments.Add(entry.Symbol, list)
                                    }
                                    list.Add(assignment)
                                }
                            }
                        } else if assignment.Left is ElementAccessExpressionSyntax elemAccess {
                            for arrTarget in EnumerateEnvelopeOperandSymbols(
                                GetEnvelopeExpressionOperation(elemAccess.Expression, owningModel)
                            ) {
                                if !index.ElementWrites.TryGetValue(arrTarget, out var elemList) {
                                    elemList = List[ExpressionSyntax]()
                                    index.ElementWrites.Add(arrTarget, elemList)
                                }
                                elemList.Add(assignment)
                            }
                        } else if owningModel.GetSymbolInfo(assignment.Left).Symbol?.OriginalDefinition is {} target {
                            if !index.Assignments.TryGetValue(target, out var list) {
                                list = List[ExpressionSyntax]()
                                index.Assignments.Add(target, list)
                            }
                            list.Add(assignment)
                        }
                    }
                    case increment is ExpressionSyntax when IncrementOperand(increment) is {} incremented {
                        CompilationMeasurements.Count("translation.cross_project_envelope_scope_node_visits")
                        if Unparenthesize(incremented) is ElementAccessExpressionSyntax incrementedElement {
                            for arrTarget in EnumerateEnvelopeOperandSymbols(
                                GetEnvelopeExpressionOperation(incrementedElement.Expression, owningModel)
                            ) {
                                if !index.ElementWrites.TryGetValue(arrTarget, out var elemList) {
                                    elemList = List[ExpressionSyntax]()
                                    index.ElementWrites.Add(arrTarget, elemList)
                                }
                                elemList.Add(increment)
                            }
                        } else if owningModel
                            .GetSymbolInfo(incremented)
                            .Symbol
                            ?.OriginalDefinition is {} incrementedTarget {
                            if !index.Assignments.TryGetValue(incrementedTarget, out var list) {
                                list = List[ExpressionSyntax]()
                                index.Assignments.Add(incrementedTarget, list)
                            }
                            list.Add(increment)
                        }
                    }
                    case argument is ArgumentSyntax when !argument.RefKindKeyword.IsKind(SyntaxKind.None) &&
                        !argument.RefKindKeyword.IsKind(SyntaxKind.InKeyword) {
                        CompilationMeasurements.Count("translation.cross_project_envelope_scope_node_visits")
                        if this.ByRefArgumentMayWrite(argument, owningModel) {
                            RecordEnvelopeByRefTargets(
                                argument.Expression,
                                owningModel,
                                index.ByRefWrites,
                                index.ByRefArrayElementWrites
                            )
                        }
                    }
                    case refExpr is RefExpressionSyntax {
                        if IsReadOnlyRefLocalInitializer(refExpr, owningModel) {
                            continue
                        }
                        CompilationMeasurements.Count("translation.cross_project_envelope_scope_node_visits")
                        if TryGetLocalRefAliasDestination(refExpr, owningModel) is {} aliasLocal {
                            let aliasTargets = HashSet[ISymbol](SymbolEqualityComparer.Default)
                            let elemTargets = HashSet[ISymbol](SymbolEqualityComparer.Default)
                            RecordEnvelopeByRefTargets(refExpr.Expression, owningModel, aliasTargets, elemTargets)
                            for targetSym in aliasTargets {
                                AddAliasEdge(index.RefAliases, targetSym, aliasLocal)
                            }
                            for elemSym in elemTargets {
                                AddAliasEdge(index.ElementRefAliases, elemSym, aliasLocal)
                            }
                        } else {
                            RecordEnvelopeByRefTargets(
                                refExpr.Expression,
                                owningModel,
                                index.ByRefWrites,
                                index.ByRefArrayElementWrites
                            )
                        }
                    }
                    case invocation is InvocationExpressionSyntax{Expression: MemberAccessExpressionSyntax member} when
                    this.ByRefExtensionReceiverMayWrite(invocation, owningModel) {
                        CompilationMeasurements.Count("translation.cross_project_envelope_scope_node_visits")
                        RecordEnvelopeByRefTargets(
                            member.Expression,
                            owningModel,
                            index.ByRefWrites,
                            index.ByRefArrayElementWrites
                        )
                    }
                }
            }
            return index
        }

        private func RecordEnvelopeByRefTargets(
            expression ExpressionSyntax,
            model SemanticModel,
            byRefWrites HashSet[ISymbol],
            byRefArrayElements HashSet[ISymbol]?
        ) {
            let expr = Unparenthesize(expression)
            switch expr {
                case refExpr is RefExpressionSyntax {
                    RecordEnvelopeByRefTargets(refExpr.Expression, model, byRefWrites, byRefArrayElements)
                }
                case cond is ConditionalExpressionSyntax {
                    RecordEnvelopeByRefTargets(cond.WhenTrue, model, byRefWrites, byRefArrayElements)
                    RecordEnvelopeByRefTargets(cond.WhenFalse, model, byRefWrites, byRefArrayElements)
                }
                case elemAccess is ElementAccessExpressionSyntax {
                    if byRefArrayElements != nil {
                        for arrTarget in EnumerateEnvelopeOperandSymbols(
                            GetEnvelopeExpressionOperation(elemAccess.Expression, model)
                        ) {
                            byRefArrayElements.Add(arrTarget)
                        }
                    }
                }
                case declExpr is DeclarationExpressionSyntax {
                    if declExpr.Designation is SingleVariableDesignationSyntax single && model.GetDeclaredSymbol(single)
                        ?.OriginalDefinition is {} target {
                        byRefWrites.Add(target)
                    }
                }
                default {
                    if model.GetSymbolInfo(expr).Symbol?.OriginalDefinition is {} target &&
                        target is ILocalSymbol or
                        IFieldSymbol or
                        IPropertySymbol or
                        IParameterSymbol {
                        byRefWrites.Add(target)
                    }
                }
            }
        }

        private func ResolveEnvelopeArrayStorageOwner(
            symbol ISymbol,
            model SemanticModel,
            state EnvelopeQueryState?
        ) ISymbol {
            let canonical = symbol.OriginalDefinition
            return ObliviousNullabilityAnalyzer.GetArrayStorageOwner(
                canonical,
                model,
                HashSet[ISymbol](SymbolEqualityComparer.Default),
                allowReferenceUpcasts: true,
                resolvedCache: state?.ResolvedArrayStorageOwners
            ) ??
                canonical
        }

        // `onInvocation` receives each call whose result is an operand, for call-site alias binding.
        private func EnumerateEnvelopeOperandSymbols(
            operation IOperation?,
            includeTupleElements bool = false,
            onInvocation Action[IOperation]? = nil,
            onIndexer Action[IPropertyReferenceOperation]? = nil,
            valueResult bool = false
        ) sequence[ISymbol] {
            if operation == nil {
                yield break
            }
            var current = operation
            while current is IConversionOperation conversion && conversion.OperatorMethod == nil {
                current = conversion.Operand
            }
            switch current {
                case local is ILocalReferenceOperation {
                    yield local.Local.OriginalDefinition
                }
                case field is IFieldReferenceOperation {
                    yield field.Field.OriginalDefinition
                }
                case property is IPropertyReferenceOperation {
                    if !property.Arguments.IsEmpty {
                        onIndexer?.Invoke(property)
                    }
                    yield property.Property.OriginalDefinition
                }
                case parameter is IParameterReferenceOperation {
                    yield parameter.Parameter.OriginalDefinition
                }
                case invocation is IInvocationOperation {
                    onInvocation?.Invoke(invocation)
                    yield invocation.TargetMethod.OriginalDefinition
                }
                // A user-defined operator is a call whose result can be one of its operands.
                case userOperator is IOperation when userOperator is IBinaryOperation or
                    IUnaryOperation or
                    IConversionOperation &&
                    CallTarget(userOperator) is {} operatorMethod {
                    onInvocation?.Invoke(userOperator)
                    yield operatorMethod.OriginalDefinition
                }
                case placeholder is IConditionalAccessInstanceOperation {
                    for s in EnumerateEnvelopeOperandSymbols(
                        ConditionalAccessReceiverOf(placeholder),
                        includeTupleElements,
                        onInvocation,
                        onIndexer,
                        valueResult: valueResult
                    ) {
                        yield s
                    }
                }
                // `r?.M()` yields what its non-null branch yields; that branch reads the receiver
                // through the conditional access instance.
                case conditionalAccess is IConditionalAccessOperation {
                    for s in EnumerateEnvelopeOperandSymbols(
                        conditionalAccess.WhenNotNull,
                        includeTupleElements,
                        onInvocation,
                        onIndexer,
                        valueResult: valueResult
                    ) {
                        yield s
                    }
                }
                case cond is IConditionalOperation {
                    for s in EnumerateEnvelopeOperandSymbols(
                        cond.WhenTrue,
                        includeTupleElements,
                        onInvocation,
                        onIndexer,
                        valueResult: valueResult
                    ) {
                        yield s
                    }
                    for s in EnumerateEnvelopeOperandSymbols(
                        cond.WhenFalse,
                        includeTupleElements,
                        onInvocation,
                        onIndexer,
                        valueResult: valueResult
                    ) {
                        yield s
                    }
                }
                // In the value view, `a ?? b` yields `a` only when `a` is non-null.
                case coal is ICoalesceOperation when valueResult {
                    for s in EnumerateEnvelopeOperandSymbols(
                        coal.WhenNull,
                        includeTupleElements,
                        onInvocation,
                        onIndexer,
                        valueResult: valueResult
                    ) {
                        yield s
                    }
                }
                case coal is ICoalesceOperation {
                    for s in EnumerateEnvelopeOperandSymbols(
                        coal.Value,
                        includeTupleElements,
                        onInvocation,
                        onIndexer,
                        valueResult: valueResult
                    ) {
                        yield s
                    }
                    for s in EnumerateEnvelopeOperandSymbols(
                        coal.WhenNull,
                        includeTupleElements,
                        onInvocation,
                        onIndexer,
                        valueResult: valueResult
                    ) {
                        yield s
                    }
                }
                case sw is ISwitchExpressionOperation {
                    for arm in sw.Arms {
                        for s in EnumerateEnvelopeOperandSymbols(
                            arm.Value,
                            includeTupleElements,
                            onInvocation,
                            onIndexer,
                            valueResult: valueResult
                        ) {
                            yield s
                        }
                    }
                }
                // In the value view, an assignment yields its value, not the prior target value.
                case assign is ISimpleAssignmentOperation when valueResult {
                    for s in EnumerateEnvelopeOperandSymbols(
                        assign.Value,
                        includeTupleElements,
                        onInvocation,
                        onIndexer,
                        valueResult: valueResult
                    ) {
                        yield s
                    }
                }
                case coalAssign is ICoalesceAssignmentOperation when valueResult {
                    for s in EnumerateEnvelopeOperandSymbols(
                        coalAssign.Value,
                        includeTupleElements,
                        onInvocation,
                        onIndexer,
                        valueResult: valueResult
                    ) {
                        yield s
                    }
                }
                case assign is ISimpleAssignmentOperation {
                    for s in EnumerateEnvelopeOperandSymbols(
                        assign.Target,
                        includeTupleElements,
                        onInvocation,
                        onIndexer,
                        valueResult: valueResult
                    ) {
                        yield s
                    }
                    for s in EnumerateEnvelopeOperandSymbols(
                        assign.Value,
                        includeTupleElements,
                        onInvocation,
                        onIndexer,
                        valueResult: valueResult
                    ) {
                        yield s
                    }
                }
                case coalAssign is ICoalesceAssignmentOperation {
                    for s in EnumerateEnvelopeOperandSymbols(
                        coalAssign.Target,
                        includeTupleElements,
                        onInvocation,
                        onIndexer,
                        valueResult: valueResult
                    ) {
                        yield s
                    }
                    for s in EnumerateEnvelopeOperandSymbols(
                        coalAssign.Value,
                        includeTupleElements,
                        onInvocation,
                        onIndexer,
                        valueResult: valueResult
                    ) {
                        yield s
                    }
                }
                case tuple is ITupleOperation when includeTupleElements {
                    for elem in tuple.Elements {
                        for s in EnumerateEnvelopeOperandSymbols(
                            elem,
                            includeTupleElements,
                            onInvocation,
                            onIndexer,
                            valueResult: valueResult
                        ) {
                            yield s
                        }
                    }
                }
                // An array of arrays holds its element arrays, so the container stands for them (#5964).
                case element is IArrayElementReferenceOperation when element.Type is IArrayTypeSymbol {
                    for s in EnumerateEnvelopeOperandSymbols(
                        element.ArrayReference,
                        includeTupleElements,
                        onInvocation,
                        onIndexer,
                        valueResult: valueResult
                    ) {
                        yield s
                    }
                }
                case IArrayCreationOperation{
                    Type: IArrayTypeSymbol{ElementType: IArrayTypeSymbol},
                    Initializer: {} nestedArrays
                } {
                    for elem in this.ArrayInitializerLeaves(nestedArrays) {
                        for s in EnumerateEnvelopeOperandSymbols(
                            elem,
                            includeTupleElements,
                            onInvocation,
                            onIndexer,
                            valueResult: valueResult
                        ) {
                            yield s
                        }
                    }
                }
                // A collection expression of arrays holds its elements and the arrays of each spread.
                case collection is ICollectionExpressionOperation when collection.Type is IArrayTypeSymbol{
                    ElementType: IArrayTypeSymbol
                } {
                    for elem in collection.Elements {
                        let held = if elem is ISpreadOperation spread {
                            spread.Operand
                        } else {
                            elem
                        }
                        for s in EnumerateEnvelopeOperandSymbols(
                            held,
                            includeTupleElements,
                            onInvocation,
                            onIndexer,
                            valueResult: valueResult
                        ) {
                            yield s
                        }
                    }
                }
            }
        }

        // Issue #5964: one binding for each call: an invocation, or a user-defined operator whose
        // operands are its actuals in parameter order.
        private func CallTarget(call IOperation?) IMethodSymbol? -> switch call {
            case invocation is IInvocationOperation: invocation.TargetMethod
            case binary is IBinaryOperation: binary.OperatorMethod
            case unary is IUnaryOperation: unary.OperatorMethod
            case compound is ICompoundAssignmentOperation: compound.OperatorMethod
            case increment is IIncrementOrDecrementOperation: increment.OperatorMethod
            case conversion is IConversionOperation: conversion.OperatorMethod
            default: default(IMethodSymbol?)
        }

        private func CallActuals(call IOperation)[]IOperation? {
            switch call {
                case invocation is IInvocationOperation {
                    let actuals = [invocation.TargetMethod.Parameters.Length]IOperation?
                    for argument in invocation.Arguments {
                        if argument.Parameter is {} formal && formal.Ordinal < actuals.Length {
                            actuals[formal.Ordinal] = argument.Value
                        }
                    }
                    return actuals
                }
                default {
                    return switch call {
                        case binary is IBinaryOperation: []IOperation? {binary.LeftOperand, binary.RightOperand}
                        case unary is IUnaryOperation: []IOperation? {unary.Operand}
                        case compound is ICompoundAssignmentOperation: []IOperation? {compound.Target, compound.Value}
                        case increment is IIncrementOrDecrementOperation: []IOperation? {increment.Target}
                        case conversion is IConversionOperation: []IOperation? {conversion.Operand}
                        default: []IOperation? {}
                    }
                }
            }
        }

        // Issue #5964: a user-defined operator call. A lifted operator with a nullable result
        // returns null without the call when an operand is null.
        private func OperatorCallResultMayBeNull(
            operation IOperation,
            isLifted bool,
            model SemanticModel,
            state EnvelopeQueryState?
        ) bool {
            let actuals = CallActuals(operation)
            if isLifted && IsNullableValueType(operation.Type) && actuals.Any(
                (actual IOperation?) -> this.OperationEnvelopeMayBeNull(actual, model, state)
            ) {
                return true
            }
            return CallTarget(operation) is {} callee && this.CallResultMayBeNull(callee, actuals, model, state)
        }

        // Issue #5964: the pattern that declares a local, or nil for another local.
        private func DeclaringPatternOf(local ILocalSymbol, model SemanticModel) IPatternOperation? {
            for declaration in local.DeclaringSyntaxReferences {
                if declaration.GetSyntax().Parent is {} patternSyntax && model.GetOperation(
                    patternSyntax
                ) is IPatternOperation pattern {
                    return pattern
                }
            }
            return nil
        }

        // Issue #5964: the value that a pattern matches: the input of an `is`, `switch` statement, or
        // `switch` expression. With `allowNested`, a property subpattern matches that member and
        // another nested pattern matches the root input, which holds the part it binds.
        private func PatternInputOf(pattern IPatternOperation, allowNested bool) IOperation? {
            var top IOperation = pattern
            while top.Parent is IPatternOperation || top.Parent is IPropertySubpatternOperation {
                if !allowNested {
                    return nil
                }
                if top.Parent is IPropertySubpatternOperation subpattern {
                    return subpattern.Member
                }
                if top.Parent is {} next {
                    top = next
                }
            }
            return switch top.Parent {
                case isPattern is IIsPatternOperation: isPattern.Value
                case caseClause is IPatternCaseClauseOperation: (caseClause.Parent?.Parent as ISwitchOperation)?.Value
                case arm is ISwitchExpressionArmOperation: (arm.Parent as ISwitchExpressionOperation)?.Value
                default: default(IOperation?)
            }
        }

        // Issue #5964: the receiver that a conditional access instance stands for: the operand of
        // the nearest enclosing conditional access whose non-null branch contains it. A placeholder
        // in the operand of an inner conditional access belongs to an outer one.
        private func ConditionalAccessReceiverOf(placeholder IConditionalAccessInstanceOperation) IOperation? {
            var child IOperation = placeholder
            var parent = placeholder.Parent
            while parent != nil {
                if parent is IConditionalAccessOperation conditionalAccess && object.ReferenceEquals(
                    conditionalAccess.WhenNotNull,
                    child
                ) {
                    return conditionalAccess.Operation
                }
                child = parent
                parent = parent.Parent
            }
            return nil
        }

        // Issue #5964: the receiver expression of a member binding, by the same rule.
        private func ConditionalAccessReceiverSyntax(binding SyntaxNode) ExpressionSyntax? {
            var child = binding
            var parent = binding.Parent
            while parent != nil {
                if parent is ConditionalAccessExpressionSyntax conditionalAccess &&
                    conditionalAccess.WhenNotNull == child {
                    return conditionalAccess.Expression
                }
                child = parent
                parent = parent.Parent
            }
            return nil
        }

        // Issue #5964: a type whose values have element contents: an array or a collection type.
        private func TypeHasElementContract(type ITypeSymbol?) bool -> type is IArrayTypeSymbol ||
            GetCollectionTargetElementType(type) != nil

        // Issue #5964: the values that a local function returns: its expression body, or each return
        // statement outside nested functions.
        private func LocalFunctionReturnedOperations(localFunction IMethodSymbol) List[IOperation] {
            let result = List[IOperation]()
            for reference in localFunction.OriginalDefinition.DeclaringSyntaxReferences {
                if reference.GetSyntax() is not LocalFunctionStatementSyntax declaration {
                    continue
                }
                using let localScope = this.context.UseSemanticModelForSymbol(declaration.SyntaxTree, localFunction)
                if localScope == nil {
                    continue
                }
                let localModel = this.context.SemanticModel
                if declaration.ExpressionBody is {} arrow {
                    if GetEnvelopeExpressionOperation(arrow.Expression, localModel) is {} arrowValue {
                        result.Add(arrowValue)
                    }
                } else if declaration.Body is {} block {
                    for node in block.DescendantNodes(
                        (n SyntaxNode) -> n is not(AnonymousFunctionExpressionSyntax or LocalFunctionStatementSyntax)
                    ) {
                        if node is ReturnStatementSyntax{Expression: {} returnedExpr} &&
                            GetEnvelopeExpressionOperation(returnedExpr, localModel) is {} returnedValue {
                            result.Add(returnedValue)
                        }
                    }
                }
            }
            return result
        }

        // Issue #5964: the array that a view factory or view constructor views: its receiver, or the
        // argument for its first formal.
        private func ViewSourceOperand(view IOperation) IOperation? -> switch view {
            case factory is IInvocationOperation: factory.Instance ??
                factory
                .Arguments
                .FirstOrDefault((argument IArgumentOperation) -> argument.Parameter?.Ordinal == 0)
                ?.Value
            case creation is IObjectCreationOperation: creation
                .Arguments
                .FirstOrDefault((argument IArgumentOperation) -> argument.Parameter?.Ordinal == 0)
                ?.Value
            default: default(IOperation?)
        }

        // Issue #5964: the element values of an array initializer. A rectangular array nests one
        // initializer for each dimension, so its elements are the leaves.
        private func ArrayInitializerLeaves(initializer IArrayInitializerOperation) sequence[IOperation] {
            for element in initializer.ElementValues {
                if element is IArrayInitializerOperation nested {
                    for leaf in this.ArrayInitializerLeaves(nested) {
                        yield leaf
                    }
                } else {
                    yield element
                }
            }
        }

        // Issue #5964: a call result aliases the actual arguments at the formal positions that
        // the callee returns. Each call binds its own actuals, so calls do not share them.
        private func ForEachReturnedActual(
            call IOperation,
            aliasSources Dictionary[ISymbol, List[ISymbol]],
            summaries Dictionary[ISymbol, HashSet[int32]],
            sink Action[ISymbol]
        ) {
            if CallTarget(call) is not{} callee {
                return
            }
            let ordinals = this.ReturnedFormalOrdinals(callee.OriginalDefinition, aliasSources, summaries)
            if ordinals.Count == 0 {
                return
            }
            let actuals = CallActuals(call)
            for ordinal in ordinals {
                if ordinal >= actuals.Length {
                    continue
                }
                for actual in EnumerateEnvelopeOperandSymbols(
                    actuals[ordinal],
                    onInvocation: (nested IOperation) -> this.ForEachReturnedActual(
                        nested,
                        aliasSources,
                        summaries,
                        sink
                    )
                ) {
                    if IsArrayOrErasedCarrierSymbol(actual) {
                        sink(actual)
                    }
                }
            }
        }

        // Issue #5964: the overridden and interface members through which a call can dispatch to this member.
        private func EnvelopeDispatchSlots(symbol ISymbol) sequence[ISymbol] {
            var overridden ISymbol? = switch symbol {
                case method is IMethodSymbol: method.OverriddenMethod
                case property is IPropertySymbol: property.OverriddenProperty
                default: default(ISymbol?)
            }
            while overridden != nil {
                yield overridden.OriginalDefinition
                overridden = switch overridden {
                    case method is IMethodSymbol: method.OverriddenMethod
                    case property is IPropertySymbol: property.OverriddenProperty
                    default: default(ISymbol?)
                }
            }
            if symbol.IsStatic || symbol.ContainingType is not{} owner {
                yield break
            }
            for contract in owner.AllInterfaces {
                for slot in contract.GetMembers() {
                    if (slot is IMethodSymbol || slot is IPropertySymbol) &&
                        (slot.Name == symbol.Name || symbol.Name.EndsWith("." + slot.Name, StringComparison.Ordinal)) &&
                        SymbolEqualityComparer.Default.Equals(
                        owner.FindImplementationForInterfaceMember(slot)?.OriginalDefinition,
                        symbol.OriginalDefinition
                    ) {
                        yield slot.OriginalDefinition
                    }
                }
            }
        }

        // Returns the ordinals of the callee formals that its result can alias. An override is not
        // bound here: a call that can dispatch to an override has storage effects that escape its arrays.
        private func ReturnedFormalOrdinals(
            callee IMethodSymbol,
            aliasSources Dictionary[ISymbol, List[ISymbol]],
            summaries Dictionary[ISymbol, HashSet[int32]]
        ) HashSet[int32] {
            if summaries.TryGetValue(callee, out var cached) {
                return cached
            }
            let ordinals = HashSet[int32]()
            summaries.Add(callee, ordinals)
            let visited = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let queue = Queue[ISymbol]()
            visited.Add(callee)
            queue.Enqueue(callee)
            while queue.Count != 0 {
                let current = queue.Dequeue()
                if current is IParameterSymbol{ContainingSymbol: IMethodSymbol owner} formal &&
                    SymbolEqualityComparer.Default.Equals(owner.OriginalDefinition, callee) {
                    ordinals.Add(formal.Ordinal)
                }
                if aliasSources.TryGetValue(current, out var sources) {
                    for src in sources {
                        if visited.Add(src) {
                            queue.Enqueue(src)
                        }
                    }
                }
            }
            return ordinals
        }

        // Issue #5964: the containers that a slot of an array of arrays belongs to. Every insertion
        // form (element writes, deconstruction targets) uses this one rule.
        private func ArrayContainersOfSlot(target IOperation?) sequence[ISymbol] {
            var current = target
            while current is IConversionOperation conv && conv.OperatorMethod == nil && !conv.IsTryCast {
                current = conv.Operand
            }
            if current is not IArrayElementReferenceOperation{Type: IArrayTypeSymbol} slot {
                yield break
            }
            for container in EnumerateEnvelopeOperandSymbols(slot.ArrayReference) {
                if IsArrayOrErasedCarrierSymbol(container) {
                    yield container
                }
            }
        }

        // `addCall` receives each paired call whose result a target holds, for call-site alias binding.
        private func RecordDeconstructionAliasEdges(
            targetOp IOperation?,
            valueOp IOperation?,
            addAlias Action[ISymbol, ISymbol],
            addCall Action[ISymbol, IOperation]
        ) {
            var currentTarget = targetOp
            while currentTarget is IConversionOperation conv && conv.OperatorMethod == nil {
                currentTarget = conv.Operand
            }
            if currentTarget is IDeclarationExpressionOperation declTarget {
                currentTarget = declTarget.Expression
            }
            if currentTarget == nil {
                return
            }
            var currentValue = valueOp
            while currentValue is IConversionOperation conv && conv.OperatorMethod == nil {
                currentValue = conv.Operand
            }
            if currentTarget is ITupleOperation targetTuple {
                switch currentValue {
                    case valueTuple is ITupleOperation when valueTuple.Elements.Length == targetTuple.Elements.Length {
                        for var i = 0; i < targetTuple.Elements.Length; i++ {
                            RecordDeconstructionAliasEdges(
                                targetTuple.Elements[i],
                                valueTuple.Elements[i],
                                addAlias,
                                addCall
                            )
                        }
                    }
                    case cond is IConditionalOperation {
                        RecordDeconstructionAliasEdges(currentTarget, cond.WhenTrue, addAlias, addCall)
                        RecordDeconstructionAliasEdges(currentTarget, cond.WhenFalse, addAlias, addCall)
                    }
                    case coal is ICoalesceOperation {
                        RecordDeconstructionAliasEdges(currentTarget, coal.Value, addAlias, addCall)
                        RecordDeconstructionAliasEdges(currentTarget, coal.WhenNull, addAlias, addCall)
                    }
                    case sw is ISwitchExpressionOperation {
                        for arm in sw.Arms {
                            RecordDeconstructionAliasEdges(currentTarget, arm.Value, addAlias, addCall)
                        }
                    }
                    default {
                        // A non-literal value cannot be paired by position, so each holder of the
                        // tuple may hold each array in the value.
                        let holders = List[ISymbol]()
                        for element in targetTuple.Elements {
                            holders.AddRange(this.ArrayContainersOfSlot(element))
                        }
                        for entry in this.EnumerateDeconstructionTargetSymbols(currentTarget) {
                            if !entry.IsArrayElement && IsArrayOrErasedCarrierSymbol(entry.Symbol) {
                                holders.Add(entry.Symbol)
                            }
                        }
                        for holder in holders {
                            for src in EnumerateEnvelopeOperandSymbols(
                                currentValue,
                                includeTupleElements: true,
                                onInvocation: (call IOperation) -> addCall(holder, call)
                            ) {
                                if IsArrayOrErasedCarrierSymbol(src) {
                                    addAlias(holder, src)
                                }
                            }
                        }
                    }
                }
                return
            }
            // A slot of an array of arrays inserts the value into its container.
            for container in this.ArrayContainersOfSlot(currentTarget) {
                for src in EnumerateEnvelopeOperandSymbols(
                    currentValue,
                    onInvocation: (call IOperation) -> addCall(container, call)
                ) {
                    if IsArrayOrErasedCarrierSymbol(src) {
                        addAlias(container, src)
                    }
                }
            }
            let targetSym ISymbol? = switch currentTarget {
                case local is ILocalReferenceOperation: local.Local.OriginalDefinition
                case field is IFieldReferenceOperation: field.Field.OriginalDefinition
                case property is IPropertyReferenceOperation: property.Property.OriginalDefinition
                case parameter is IParameterReferenceOperation: parameter.Parameter.OriginalDefinition
                default: default(ISymbol?)
            }
            if targetSym is {} heldTarget && IsArrayOrErasedCarrierSymbol(heldTarget) {
                for src in EnumerateEnvelopeOperandSymbols(
                    currentValue,
                    onInvocation: (call IOperation) -> addCall(heldTarget, call)
                ) {
                    if IsArrayOrErasedCarrierSymbol(src) {
                        addAlias(heldTarget, src)
                    }
                }
            }
        }

        private func IsTrustedFrameworkMember(member ISymbol?) bool -> member != nil &&
            member.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
            this.IsTrustedFrameworkAssembly(member.ContainingAssembly)

        // Framework identity uses the canonical trusted effect image model, not assembly names (#5964).
        private func IsTrustedFrameworkAssembly(assembly IAssemblySymbol?) bool -> assembly != nil &&
            this.ImportedAssemblyHasTrustedEffectModel(assembly)

        private func IsTrustedArrayViewType(type ITypeSymbol?) bool -> type is INamedTypeSymbol view &&
            this.IsTrustedFrameworkMember(view.OriginalDefinition) && this.EffectTypeName(view) is (
            "System.Span`1" or
                "System.ReadOnlySpan`1" or
                "System.Memory`1" or
                "System.ReadOnlyMemory`1" or
                "System.ArraySegment`1"
        )

        // Issue #5964: a local array view holds the contents of the views written to it. Its writes come
        // from the scope write index. A use other than an element read, a length read, or a whole
        // reassignment can write through the view, so the contents stay unproven. The viewed arrays
        // keep their own writes and escapes.
        private func ViewLocalContentsMayBeNull(local ILocalSymbol, state EnvelopeQueryState?) bool {
            let canonical = local.OriginalDefinition
            let scope_ = this.GetNullabilityScope(canonical)
            let scopeOwner = this.context.SourceCompilation(canonical) ??
                (
                if canonical.ContainingSymbol != nil {
                    this.context.SourceCompilation(canonical.ContainingSymbol)
                } else {
                    default(CSharpCompilation?)
                }
            )
            if scope_ == nil || scopeOwner == nil || !scopeOwner.ContainsSyntaxTree(scope_.SyntaxTree) {
                return true
            }
            let index = this.GetOrBuildScopeWriteIndex(scope_, scopeOwner, state)
            using let scopeModel = this.context.UseSemanticModelFor(scope_.SyntaxTree, scopeOwner)
            let viewModel = this.context.SemanticModel
            let writes = this.ViewRootWrites(canonical, scope_, index, viewModel)
            if !writes.OnlyRead || writes.Values.Count == 0 {
                return true
            }
            for written in writes.Values {
                if written == nil || this.SpreadOperandHasNullableElement(written, viewModel, state) {
                    return true
                }
            }
            return false
        }

        // Issue #5964: the values written to a view root (a view local or parameter) and to every scope
        // `ref` alias that shares its storage, in both alias directions: initializers, simple assignments,
        // and paired deconstruction elements. A nil value is unknown: a parameter's incoming value, a
        // `ref` initializer, a by-reference write, or an unpaired deconstruction element. The root is
        // only read when it has no alias, is not a `ref` variable, and every use of it is a read.
        private func ViewRootWrites(
            root ISymbol,
            scope_ SyntaxNode,
            index EnvelopeScopeWriteIndex,
            model SemanticModel
        )(OnlyRead bool, Values List[IOperation?]) {
            let component = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let pending = Queue[ISymbol]()
            component.Add(root)
            pending.Enqueue(root)
            while pending.Count != 0 {
                let current = pending.Dequeue()
                for edge in index.RefAliases {
                    if SymbolEqualityComparer.Default.Equals(edge.Key, current) {
                        for alias in edge.Value {
                            if component.Add(alias) {
                                pending.Enqueue(alias)
                            }
                        }
                    } else if edge.Value.Contains(current, SymbolEqualityComparer.Default) && component.Add(edge.Key) {
                        pending.Enqueue(edge.Key)
                    }
                }
            }
            var onlyRead = component.Count == 1 &&
                root is ILocalSymbol{RefKind: RefKind.None} or
                IParameterSymbol{RefKind: RefKind.None}
            let values = List[IOperation?]()
            for member in component {
                if member is IParameterSymbol || index.ByRefWrites.Contains(member) {
                    values.Add(nil)
                }
                if index.ByRefWrites.Contains(member) || !this.ViewLocalUsesAreReads(member, scope_, model) {
                    onlyRead = false
                }
                if index.Initializers.TryGetValue(member, out var inits) {
                    for declarator in inits {
                        values.Add(
                            if Unparenthesize(declarator.Initializer!!.Value) is RefExpressionSyntax {
                                default(IOperation?)
                            } else {
                                GetEnvelopeExpressionOperation(declarator.Initializer!!.Value, model)
                            }
                        )
                    }
                }
                if index.Assignments.TryGetValue(member, out var assignments) {
                    for assignment in assignments {
                        switch model.GetOperation(assignment) {
                            case simple is ISimpleAssignmentOperation {
                                values.Add(simple.Value)
                            }
                            case deconstruct is IDeconstructionAssignmentOperation {
                                this.ForEachDeconstructionPair(
                                    deconstruct.Target,
                                    deconstruct.Value,
                                    (elemTarget IOperation, elemValue IOperation?, elemType ITypeSymbol?) -> {
                                        if this.DeconstructionElementMatchesSymbol(
                                            elemTarget,
                                            member,
                                            ownReceiverOnly: false
                                        ) {
                                            values.Add(elemValue)
                                        }
                                    }
                                )
                            }
                            default {
                                values.Add(nil)
                            }
                        }
                    }
                }
            }
            return (onlyRead, values)
        }

        // Issue #5964: every use of a view local reads it: an element read, a length read, a spread or
        // foreach source, or a whole reassignment. Another use can write through the view.
        private func ViewLocalUsesAreReads(local ISymbol, scope_ SyntaxNode, model SemanticModel) bool {
            for use in scope_.DescendantNodes().OfType[IdentifierNameSyntax]() {
                if !SymbolEqualityComparer.Default.Equals(model.GetSymbolInfo(use).Symbol?.OriginalDefinition, local) {
                    continue
                }
                let readsOnly = switch use.Parent {
                    case assignment is AssignmentExpressionSyntax when assignment.Left == use: assignment.IsKind(
                        SyntaxKind.SimpleAssignmentExpression
                    )
                    default: this.ViewValueIsOnlyRead(use, model)
                }
                if !readsOnly {
                    return false
                }
            }
            return true
        }

        // Issue #5964: a view value that its consumer only reads.
        private func ViewValueIsOnlyRead(view ExpressionSyntax, model SemanticModel) bool {
            var value SyntaxNode = view
            while value.Parent is ParenthesizedExpressionSyntax wrapper {
                value = wrapper
            }
            return switch value.Parent {
                case access is ElementAccessExpressionSyntax when access.Expression == value: !this.IsWrittenOrReferenced(
                    access,
                    model
                )
                case member is MemberAccessExpressionSyntax when member.Expression == value: member
                    .Name
                    .Identifier
                    .ValueText is ("Length" or "IsEmpty" or "Count")
                case SpreadElementSyntax: true
                case loop is ForEachStatementSyntax when loop.Expression == value: loop.Type is not RefTypeSyntax
                default: false
            }
        }

        // Issue #5964: the arrays that a view expression views, through view conversions, view
        // factories, view constructors, and `Memory<T>.Span`.
        private func ViewSourceArrays(view IOperation?) sequence[ISymbol] {
            var current = view
            while true {
                switch current {
                    case conversion is IConversionOperation when conversion.OperatorMethod == nil ||
                        this.IsTrustedFrameworkArrayViewMethod(conversion.OperatorMethod) {
                        current = conversion.Operand
                    }
                    case factory is IInvocationOperation when this.IsTrustedFrameworkArrayViewMethod(
                        factory.TargetMethod
                    ) {
                        current = this.ViewSourceOperand(factory)
                    }
                    case creation is IObjectCreationOperation when this.IsTrustedArrayViewType(creation.Type) {
                        current = this.ViewSourceOperand(creation)
                    }
                    case spanProperty is IPropertyReferenceOperation when spanProperty.Property.Name == "Span" &&
                        this.IsTrustedArrayViewType(spanProperty.Instance?.Type) {
                        current = spanProperty.Instance
                    }
                    default {
                        for symbol in EnumerateEnvelopeOperandSymbols(current) {
                            if IsArrayOrErasedCarrierSymbol(symbol) {
                                yield symbol
                            }
                        }
                        yield break
                    }
                }
            }
        }

        // Issue #5964: a view value that its consumer only reads: directly, or as a value written to a view
        // local or parameter that is only read. Any other consumer, such as a field, a box, or an argument,
        // keeps the view and can write through it.
        private func ViewConsumerIsOnlyRead(view ExpressionSyntax, model SemanticModel) bool {
            if this.ViewValueIsOnlyRead(view, model) || this.ViewArgumentIsOnlyRead(view, model) {
                return true
            }
            var consumer SyntaxNode = view
            while consumer.Parent is ParenthesizedExpressionSyntax wrapper {
                consumer = wrapper
            }
            let root ISymbol? = switch consumer.Parent {
                case EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax declarator}: model.GetDeclaredSymbol(
                    declarator
                )
                case assignment is AssignmentExpressionSyntax when assignment.Right == consumer && assignment.IsKind(
                    SyntaxKind.SimpleAssignmentExpression
                ): model
                    .GetSymbolInfo(assignment.Left).Symbol
                default: default(ISymbol?)
            }
            return root is {} viewRoot && viewRoot is ILocalSymbol or IParameterSymbol && this.ViewRootWritesOf(
                viewRoot,
                model
            )
                .OnlyRead
        }

        // Issue #5964: the writes of a view-typed local or parameter in its own scope. An unresolved
        // scope is unknown and not only read.
        private func ViewRootWritesOf(root ISymbol, model SemanticModel)(OnlyRead bool, Values List[IOperation?]) {
            let canonical = root.OriginalDefinition
            if !this.IsTrustedArrayViewType(ObliviousNullabilityAnalyzer.SymbolValueType(canonical)) ||
                this.GetNullabilityScope(canonical) is not{} viewScope {
                return (false, List[IOperation?]())
            }
            // The root must be declared inside the scope whose uses prove it; another symbol proves nothing.
            let declaration = canonical.DeclaringSyntaxReferences.FirstOrDefault()
            if declaration == nil || !object.ReferenceEquals(declaration.SyntaxTree, viewScope.SyntaxTree) ||
                !viewScope.FullSpan.Contains(declaration.Span) {
                return (false, List[IOperation?]())
            }
            if object.ReferenceEquals(model.SyntaxTree, viewScope.SyntaxTree) {
                let index = this.GetOrBuildScopeWriteIndex(viewScope, this.context.Compilation, nil)
                return this.ViewRootWrites(canonical, viewScope, index, model)
            }
            // A callee formal can live in another tree of its own source compilation.
            let scopeOwner = this.context.SourceCompilation(canonical.ContainingSymbol!!)
            if scopeOwner == nil || !scopeOwner.ContainsSyntaxTree(viewScope.SyntaxTree) {
                return (false, List[IOperation?]())
            }
            let index = this.GetOrBuildScopeWriteIndex(viewScope, scopeOwner, nil)
            using let scopeModel = this.context.UseSemanticModelFor(viewScope.SyntaxTree, scopeOwner)
            return this.ViewRootWrites(canonical, viewScope, index, this.context.SemanticModel)
        }

        // Issue #5964: a view passed as a call argument (or an extension receiver) is only read when the
        // call provably keeps no copy of it and writes no element through it: the bound formal of a
        // non-virtual source callee is only read (`ViewRootWrites`), or a trusted framework call is pure
        // and non-aliasing. A formal that is returned, stored, or passed on keeps the view.
        private func ViewArgumentIsOnlyRead(view ExpressionSyntax, model SemanticModel) bool {
            var current = model.GetOperation(Unparenthesize(view) ?? view)
            while current?.Parent is IConversionOperation conversion &&
                (
                conversion.OperatorMethod == nil || this.IsTrustedFrameworkArrayViewMethod(conversion.OperatorMethod)
            ) {
                current = conversion
            }
            let argument = current?.Parent as IArgumentOperation
            let formal = argument?.Parameter
            let callee = formal?.ContainingSymbol as IMethodSymbol
            if argument == nil || formal == nil || callee == nil {
                return false
            }
            if callee.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                return argument.Parent?.Syntax is {} callSyntax &&
                    formal.Type is INamedTypeSymbol formalView &&
                    formalView.TypeArguments.Length == 1 &&
                    this.InvocationIsKnownPureNonAliasing(callSyntax, formalView.TypeArguments[0], model)
            }
            // A call that can dispatch to an override has no single body; an extern body is unknown.
            if callee.IsVirtual ||
                callee.IsAbstract ||
                callee.IsOverride ||
                callee.IsExtern ||
                callee.ContainingType?.TypeKind ==
            TypeKind.Interface {
                return false
            }
            let definition = (callee.ReducedFrom ?? callee).OriginalDefinition
            let body = definition.PartialImplementationPart ?? definition
            return formal.Ordinal < body.Parameters.Length && body.Parameters[formal.Ordinal].RefKind ==
            RefKind.None && this.ViewRootWritesOf(body.Parameters[formal.Ordinal], model).OnlyRead
        }

        // Issue #5964: an element access is written or referenced when its operation is the target of an
        // assignment or deconstruction (through tuple elements), an increment operand, a `ref` or `out`
        // argument, or a by-reference initializer or expression. An access without an operation counts.
        private func IsWrittenOrReferenced(access ExpressionSyntax, model SemanticModel) bool {
            if access.Parent is RefExpressionSyntax {
                return true
            }
            var current = model.GetOperation(access)
            if current == nil {
                return true
            }
            while current?.Parent is {} parent {
                switch parent {
                    case tuple is ITupleOperation {
                        current = tuple
                    }
                    case conversion is IConversionOperation when conversion.OperatorMethod == nil {
                        current = conversion
                    }
                    case assignment is IAssignmentOperation {
                        return object.ReferenceEquals(assignment.Target, current)
                    }
                    case deconstruct is IDeconstructionAssignmentOperation {
                        return object.ReferenceEquals(deconstruct.Target, current)
                    }
                    case IIncrementOrDecrementOperation {
                        return true
                    }
                    case argument is IArgumentOperation {
                        return argument.Parameter?.RefKind is RefKind.Ref or RefKind.Out
                    }
                    case initializer is IVariableInitializerOperation {
                        return initializer.Parent is IVariableDeclaratorOperation{Symbol: {RefKind: RefKind.Ref}}
                    }
                    default {
                        return false
                    }
                }
            }
            return false
        }

        // Issue #5964: the element indexer of a trusted array view: `Span<T>`, `ReadOnlySpan<T>`, or
        // `ArraySegment<T>`. `Memory<T>` has no element indexer; its `Span` is a view.
        private func IsTrustedSpanIndexer(property IPropertySymbol) bool -> property.IsIndexer &&
            this.IsTrustedFrameworkMember(property) && this.EffectTypeName(property.ContainingType) is (
            "System.Span`1" or "System.ReadOnlySpan`1" or "System.ArraySegment`1"
        )

        private func IsTrustedFrameworkArrayViewMethod(method IMethodSymbol?) bool {
            if method == nil || !method.DeclaringSyntaxReferences.IsDefaultOrEmpty || !this.IsTrustedFrameworkAssembly(
                method.ContainingAssembly
            ) {
                return false
            }
            let unreduced = method.ReducedFrom ?? method
            if unreduced.ContainingType == nil || unreduced.Parameters.IsEmpty {
                return false
            }
            let ownerName = this.EffectTypeName(unreduced.ContainingType)
            // `Slice` on a view is a view of the same storage.
            if !unreduced.IsStatic && unreduced.Name == "Slice" {
                return ownerName is (
                    "System.Span`1" or
                        "System.ReadOnlySpan`1" or
                        "System.Memory`1" or
                        "System.ReadOnlyMemory`1" or
                        "System.ArraySegment`1"
                ) &&
                    SymbolEqualityComparer.Default.Equals(
                    unreduced.ReturnType.OriginalDefinition,
                    unreduced.ContainingType.OriginalDefinition
                )
            }
            let isViewFactory = unreduced.Name is ("AsSpan" or "AsMemory") && ownerName == "System.MemoryExtensions"
            let isViewConversion = unreduced.MethodKind == MethodKind.Conversion &&
                ownerName is (
                "System.Span`1" or
                    "System.ReadOnlySpan`1" or
                    "System.Memory`1" or
                    "System.ReadOnlyMemory`1" or
                    "System.ArraySegment`1"
            )
            if !isViewFactory && !isViewConversion {
                return false
            }
            if unreduced.ReturnType is not INamedTypeSymbol retNamed || this.EffectTypeName(retNamed) is not(
                "System.Span`1" or
                    "System.ReadOnlySpan`1" or
                    "System.Memory`1" or
                    "System.ReadOnlyMemory`1" or
                    "System.ArraySegment`1"
            ) {
                return false
            }
            let firstParamType = unreduced.Parameters[0].Type
            return firstParamType is IArrayTypeSymbol ||
                (
                firstParamType is INamedTypeSymbol paramNamed && this.EffectTypeName(paramNamed) is (
                    "System.Span`1" or
                        "System.ReadOnlySpan`1" or
                        "System.Memory`1" or
                        "System.ReadOnlyMemory`1" or
                        "System.ArraySegment`1"
                )
            )
        }

        private func IsTrustedFrameworkPureViewOrQueryMethod(method IMethodSymbol?) bool -> method != nil &&
            method.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
            this.IsTrustedFrameworkAssembly(method.ContainingAssembly) &&
            method.ContainingType != nil &&
            CoreStorageEffects.IsPureViewOrQueryMethodOnArrayOrSpan(
            this.EffectTypeName(method.ContainingType),
            method.Name
        )

        private func InvocationIsKnownPureNonAliasing(
            call SyntaxNode,
            elementType ITypeSymbol,
            model SemanticModel
        ) bool {
            if call is not InvocationExpressionSyntax inv || model.GetSymbolInfo(inv)
                .Symbol is not IMethodSymbol callee {
                return false
            }
            return this.IsTrustedFrameworkPureViewOrQueryMethod(callee) &&
                !callee.ReturnsByRef &&
                !callee.ReturnsByRefReadonly &&
                (callee.ReturnsVoid || IsNonAliasingScalarReturnType(callee.ReturnType)) &&
                !callee.Parameters.Any((p IParameterSymbol) -> p.RefKind == RefKind.Ref || p.RefKind == RefKind.Out) &&
                !this.InvocationStorageMayWriteType(inv, elementType)
        }

        private func InvocationMayMutateOrAliasArray(
            call SyntaxNode?,
            elementType ITypeSymbol,
            model SemanticModel
        ) bool {
            if call == nil {
                return true
            }
            if this.InvocationIsKnownPureNonAliasing(call, elementType, model) {
                return false
            }
            if call is InvocationExpressionSyntax inv && model.GetSymbolInfo(inv).Symbol is IMethodSymbol callee &&
                this.IsTrustedFrameworkPureViewOrQueryMethod(callee) {
                return !this.IsTrustedFrameworkArrayViewMethod(callee) || !this.ViewConsumerIsOnlyRead(inv, model)
            }
            // A view creation retains its source array even though its constructor writes no element.
            if call is BaseObjectCreationExpressionSyntax creation && this.IsTrustedArrayViewType(
                model.GetTypeInfo(creation).Type
            ) {
                return !this.ViewConsumerIsOnlyRead(creation, model)
            }
            return this.InvocationStorageMayWriteType(call, elementType)
        }

        private func IsArrayOrErasedCarrierSymbol(symbol ISymbol?) bool {
            let declaredType = ObliviousNullabilityAnalyzer.SymbolValueType(symbol)
            return declaredType is IArrayTypeSymbol || ObliviousNullabilityAnalyzer.IsErasedArrayCarrierType(
                declaredType
            )
        }

        private func IsNonAliasingScalarReturnType(type ITypeSymbol?) bool -> type != nil &&
            (
            type.TypeKind == TypeKind.Enum ||
                type.SpecialType is SpecialType.System_Boolean or
                SpecialType.System_Char or
                SpecialType.System_SByte or
                SpecialType.System_Byte or
                SpecialType.System_Int16 or
                SpecialType.System_UInt16 or
                SpecialType.System_Int32 or
                SpecialType.System_UInt32 or
                SpecialType.System_Int64 or
                SpecialType.System_UInt64 or
                SpecialType.System_Single or
                SpecialType.System_Double or
                SpecialType.System_Decimal or
                SpecialType.System_String
        )

        private func GetEnvelopeCompilationIndex(state EnvelopeQueryState?) EnvelopeCompilationWriteIndex {
            if state?.CompilationIndex is {} existing {
                return existing
            }
            let index = EnvelopeCompilationIndices.GetValue(
                this.context.Compilation,
                (owner Microsoft.CodeAnalysis.Compilation) -> this.BuildEnvelopeCompilationIndex(
                    cast[CSharpCompilation](owner)
                )
            )
            if state != nil {
                state.CompilationIndex = index
            }
            return index
        }

        private func BuildEnvelopeCompilationIndex(compilation CSharpCompilation) EnvelopeCompilationWriteIndex {
            let index = EnvelopeCompilationWriteIndex()
            let writes = index.Writes
            let elementWrites = index.ElementWrites
            let aliasSources = Dictionary[ISymbol, List[ISymbol]](SymbolEqualityComparer.Default)
            let refAliasTargets = Dictionary[ISymbol, List[ISymbol]](SymbolEqualityComparer.Default)
            let elementRefAliasTargets = Dictionary[ISymbol, List[ISymbol]](SymbolEqualityComparer.Default)
            let localAliasWrites = List[(Alias ISymbol, Assignment ExpressionSyntax, Tree SyntaxTree)]()
            let aliasElementWrites = List[(Root ISymbol, Assignment ExpressionSyntax, Tree SyntaxTree)]()
            let pendingByRefAliases = List[(Alias ISymbol, Tree SyntaxTree)]()
            let pendingEscapes = List[(Symbol ISymbol, Call SyntaxNode?, Tree SyntaxTree)]()
            // Calls whose results flow into a consumer node, an escape, or an element write.
            let consumerCalls = List[(Consumer ISymbol, Call IOperation)]()
            let escapeCalls = List[(Call IOperation, Escape SyntaxNode?, Tree SyntaxTree)]()
            let elementCalls = List[(Call IOperation, Assignment ExpressionSyntax, Tree SyntaxTree)]()
            CompilationMeasurements.Count("translation.cross_project_envelope_compilation_index_builds")
            let AddWriteEntry = (key ISymbol, assignment ExpressionSyntax, targetSymbol ISymbol, tree SyntaxTree) -> {
                if !writes.TryGetValue(key, out var list) {
                    list = List[(Assignment ExpressionSyntax, TargetSymbol ISymbol, Tree SyntaxTree)]()
                    writes.Add(key, list)
                }
                list.Add((assignment, targetSymbol, tree))
            }
            let AddElemEntry = (key ISymbol, assignment ExpressionSyntax, tree SyntaxTree) -> {
                if !elementWrites.TryGetValue(key, out var list) {
                    list = List[(Assignment ExpressionSyntax, Tree SyntaxTree)]()
                    elementWrites.Add(key, list)
                }
                list.Add((assignment, tree))
            }
            let AddSymbolEdge = (targetMap Dictionary[ISymbol, List[ISymbol]], key ISymbol, value ISymbol) -> {
                if SymbolEqualityComparer.Default.Equals(key, value) {
                    return
                }
                if !targetMap.TryGetValue(key, out var list) {
                    list = List[ISymbol]()
                    targetMap.Add(key, list)
                }
                list.Add(value)
            }
            // Edge provenance: a returned edge holds an array only for one call result. Every other
            // edge, such as an assignment to a property or a `ref` return, is storage (#5964).
            let returnedSources = Dictionary[ISymbol, HashSet[ISymbol]](SymbolEqualityComparer.Default)
            let AddReturnedEdge = (key ISymbol, src ISymbol) -> {
                AddSymbolEdge(aliasSources, key, src)
                if !returnedSources.TryGetValue(key, out var returned) {
                    returned = HashSet[ISymbol](SymbolEqualityComparer.Default)
                    returnedSources.Add(key, returned)
                }
                returned.Add(src)
            }
            let RecordReturnedArrayAliases = (member ISymbol?, returnExpr ExpressionSyntax, model SemanticModel) -> {
                if member == nil || !IsArrayOrErasedCarrierSymbol(member) {
                    return
                }
                let canonical = member.OriginalDefinition
                let retOp = GetEnvelopeExpressionOperation(returnExpr, model)
                for src in EnumerateEnvelopeOperandSymbols(
                    retOp,
                    onInvocation: (call IOperation) -> {
                        consumerCalls.Add((canonical, call))
                        for slot in EnvelopeDispatchSlots(canonical) {
                            consumerCalls.Add((slot, call))
                        }
                    }
                ) {
                    if !IsArrayOrErasedCarrierSymbol(src) {
                        continue
                    }
                    // A call through any dispatch slot can return this body's storage.
                    AddReturnedEdge(canonical, src)
                    for slot in EnvelopeDispatchSlots(canonical) {
                        AddReturnedEdge(slot, src)
                    }
                    if canonical is IMethodSymbol{AssociatedSymbol: IPropertySymbol assocProp} {
                        AddReturnedEdge(assocProp.OriginalDefinition, src)
                        for slot in EnvelopeDispatchSlots(assocProp.OriginalDefinition) {
                            AddReturnedEdge(slot, src)
                        }
                    }
                }
            }
            let EnqueueEscapeAt = (
                expression ExpressionSyntax,
                call SyntaxNode?,
                model SemanticModel,
                tree SyntaxTree
            ) -> {
                let op = GetEnvelopeExpressionOperation(expression, model)
                for sym in EnumerateEnvelopeOperandSymbols(
                    op,
                    includeTupleElements: true,
                    onInvocation: (operandCall IOperation) -> escapeCalls.Add((operandCall, call, tree))
                ) {
                    if IsArrayOrErasedCarrierSymbol(sym) {
                        pendingEscapes.Add((sym, call, tree))
                    }
                }
            }
            let EnqueueEscape = (expression ExpressionSyntax, model SemanticModel, tree SyntaxTree) -> EnqueueEscapeAt(
                expression,
                expression.Ancestors().FirstOrDefault(
                    (node SyntaxNode) -> node is InvocationExpressionSyntax or
                        ObjectCreationExpressionSyntax or
                        ImplicitObjectCreationExpressionSyntax or
                        ElementAccessExpressionSyntax or
                        ConstructorInitializerSyntax
                ),
                model,
                tree
            )
            for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
                let tree = root.SyntaxTree
                using let modelScope = this.context.UseSemanticModelFor(tree, compilation)
                let owningModel = this.context.SemanticModel
                for candidate in TranslationContext.GetEffectiveNodes(root, compilation) {
                    CompilationMeasurements.Count("translation.cross_project_envelope_compilation_index_node_visits")
                    if candidate is TypeDeclarationSyntax typeDecl && owningModel.GetDeclaredSymbol(typeDecl)
                        ?.OriginalDefinition is INamedTypeSymbol declaredType {
                        for contract in declaredType.AllInterfaces {
                            if !index.DerivedSourceTypes.TryGetValue(
                                contract.OriginalDefinition,
                                out var implementers
                            ) {
                                implementers = List[INamedTypeSymbol]()
                                index.DerivedSourceTypes.Add(contract.OriginalDefinition, implementers)
                            }
                            if !implementers.Contains(declaredType, SymbolEqualityComparer.Default) {
                                implementers.Add(declaredType)
                            }
                        }
                        var baseType = declaredType.BaseType
                        while baseType != nil {
                            if !index.DerivedSourceTypes.TryGetValue(baseType.OriginalDefinition, out var derived) {
                                derived = List[INamedTypeSymbol]()
                                index.DerivedSourceTypes.Add(baseType.OriginalDefinition, derived)
                            }
                            if !derived.Contains(declaredType, SymbolEqualityComparer.Default) {
                                derived.Add(declaredType)
                            }
                            baseType = baseType.BaseType
                        }
                    }
                    if candidate is BaseObjectCreationExpressionSyntax{Initializer: {}} creationSyntax &&
                        owningModel
                        .GetTypeInfo(creationSyntax)
                        .Type
                        ?.OriginalDefinition is INamedTypeSymbol createdType {
                        if !index.ObjectInitializers.TryGetValue(createdType, out var creations) {
                            creations = List[(Creation SyntaxNode, Tree SyntaxTree)]()
                            index.ObjectInitializers.Add(createdType, creations)
                        }
                        creations.Add((creationSyntax, tree))
                    }
                    if candidate is ReturnStatementSyntax{Expression: {} retExpr} retStmt {
                        RecordReturnedArrayAliases(
                            owningModel.GetEnclosingSymbol(retStmt.SpanStart),
                            retExpr,
                            owningModel
                        )
                    } else if candidate is ArrowExpressionClauseSyntax{Expression: {} arrowExpr} arrowClause {
                        // Each expression body returns its value, except a non-get accessor body.
                        let ownerSym ISymbol? = switch arrowClause.Parent {
                            case accessorDecl is AccessorDeclarationSyntax when
                            !accessorDecl.IsKind(SyntaxKind.GetAccessorDeclaration): default(ISymbol?)
                            case {} owner: owningModel.GetDeclaredSymbol(owner)
                            default: default(ISymbol?)
                        }
                        RecordReturnedArrayAliases(ownerSym, arrowExpr, owningModel)
                    }
                    if candidate is IdentifierNameSyntax id && id.Ancestors().Any(
                        (a SyntaxNode) -> a is AnonymousFunctionExpressionSyntax or LocalFunctionStatementSyntax
                    ) &&
                        owningModel.GetSymbolInfo(id).Symbol is ILocalSymbol capturedLocal &&
                        IsArrayOrErasedCarrierSymbol(capturedLocal) {
                        let enclosing = owningModel.GetEnclosingSymbol(id.SpanStart)
                        if !SymbolEqualityComparer.Default.Equals(enclosing, capturedLocal.ContainingSymbol) {
                            index.CapturedOrByRefArrayVariables.Add(capturedLocal.OriginalDefinition)
                        }
                    }
                    // An array converted to a view has no call, so its consumer decides as for a view creation.
                    if candidate is ExpressionSyntax convertedArray && !SyntaxFacts.IsInTypeOnlyContext(
                        convertedArray
                    ) &&
                        (candidate.Parent as MemberAccessExpressionSyntax)?.Name != candidate {
                        let arrayConversion = owningModel.GetTypeInfo(convertedArray)
                        let viewSyntax ExpressionSyntax? = if arrayConversion.Type is IArrayTypeSymbol &&
                            this.IsTrustedArrayViewType(arrayConversion.ConvertedType) {
                            convertedArray
                        } else if convertedArray is CastExpressionSyntax cast && this.IsTrustedArrayViewType(
                            arrayConversion.Type
                        ) &&
                            owningModel.GetTypeInfo(cast.Expression).Type is IArrayTypeSymbol {
                            cast
                        } else {
                            nil
                        }
                        if viewSyntax != nil && !this.ViewConsumerIsOnlyRead(viewSyntax, owningModel) {
                            for viewed in this.ViewSourceArrays(
                                GetEnvelopeExpressionOperation(viewSyntax, owningModel)
                            ) {
                                pendingEscapes.Add((viewed, default(SyntaxNode?), tree))
                            }
                        }
                    }
                    // A view root that is not only read can write the arrays of every view written to it or
                    // to its `ref` aliases.
                    let viewRoot ISymbol? = switch candidate {
                        case VariableDeclaratorSyntax or
                            SingleVariableDesignationSyntax or
                            ParameterSyntax: owningModel.GetDeclaredSymbol(candidate)
                        default: default(ISymbol?)
                    }
                    if viewRoot is {} declaredView &&
                        declaredView is ILocalSymbol or
                        IParameterSymbol &&
                        this.IsTrustedArrayViewType(ObliviousNullabilityAnalyzer.SymbolValueType(declaredView)) {
                        let viewWrites = this.ViewRootWritesOf(declaredView, owningModel)
                        if !viewWrites.OnlyRead {
                            for written in viewWrites.Values {
                                for viewed in this.ViewSourceArrays(written) {
                                    pendingEscapes.Add((viewed, default(SyntaxNode?), tree))
                                }
                            }
                        }
                    }
                    if candidate is VariableDeclaratorSyntax{Initializer: {Value: {} initValue}} declarator &&
                        owningModel.GetDeclaredSymbol(declarator)?.OriginalDefinition is {} declTarget &&
                        IsArrayOrErasedCarrierSymbol(declTarget) {
                        let initOp = GetEnvelopeExpressionOperation(initValue, owningModel)
                        for src in EnumerateEnvelopeOperandSymbols(
                            initOp,
                            onInvocation: (call IOperation) -> consumerCalls.Add((declTarget, call))
                        ) {
                            if IsArrayOrErasedCarrierSymbol(src) {
                                AddSymbolEdge(aliasSources, declTarget, src)
                            }
                        }
                    } else if candidate is ForEachStatementSyntax iteration && owningModel.GetDeclaredSymbol(iteration)
                        ?.OriginalDefinition is {} iterationTarget &&
                        IsArrayOrErasedCarrierSymbol(iterationTarget) {
                        // A foreach variable holds each array that its sequence supplies.
                        for src in EnumerateEnvelopeOperandSymbols(
                            GetEnvelopeExpressionOperation(iteration.Expression, owningModel),
                            onInvocation: (call IOperation) -> consumerCalls.Add((iterationTarget, call))
                        ) {
                            if IsArrayOrErasedCarrierSymbol(src) {
                                AddSymbolEdge(aliasSources, iterationTarget, src)
                            }
                        }
                    } else if candidate is SingleVariableDesignationSyntax designation && owningModel.GetDeclaredSymbol(
                        designation
                    )
                        ?.OriginalDefinition is {} patternTarget &&
                        IsArrayOrErasedCarrierSymbol(patternTarget) &&
                        designation.Parent is {} patternSyntax &&
                        owningModel.GetOperation(patternSyntax) is IPatternOperation boundPattern {
                        // A pattern variable holds the value that its pattern matched.
                        for src in EnumerateEnvelopeOperandSymbols(
                            this.PatternInputOf(boundPattern, allowNested: true),
                            onInvocation: (call IOperation) -> consumerCalls.Add((patternTarget, call))
                        ) {
                            if IsArrayOrErasedCarrierSymbol(src) {
                                AddSymbolEdge(aliasSources, patternTarget, src)
                            }
                        }
                    } else if candidate is PropertyDeclarationSyntax{Initializer: {Value: {} propInit}} propDecl &&
                        owningModel.GetDeclaredSymbol(propDecl)?.OriginalDefinition is {} propTarget &&
                        IsArrayOrErasedCarrierSymbol(propTarget) {
                        let initOp = GetEnvelopeExpressionOperation(propInit, owningModel)
                        for src in EnumerateEnvelopeOperandSymbols(
                            initOp,
                            onInvocation: (call IOperation) -> consumerCalls.Add((propTarget, call))
                        ) {
                            if IsArrayOrErasedCarrierSymbol(src) {
                                AddSymbolEdge(aliasSources, propTarget, src)
                            }
                        }
                    }
                    let RecordCompilationByRef = (expr ExpressionSyntax) -> {
                        let byRefTargets = HashSet[ISymbol](SymbolEqualityComparer.Default)
                        let byRefElements = HashSet[ISymbol](SymbolEqualityComparer.Default)
                        RecordEnvelopeByRefTargets(expr, owningModel, byRefTargets, byRefElements)
                        for sym in byRefTargets {
                            if sym is ILocalSymbol{RefKind: RefKind.Ref} {
                                pendingByRefAliases.Add((sym, tree))
                            }
                            if sym is ILocalSymbol && IsArrayOrErasedCarrierSymbol(sym) {
                                index.CapturedOrByRefArrayVariables.Add(sym)
                            } else if sym is IFieldSymbol {
                                index.ByRefFieldWrites.Add(sym)
                            }
                        }
                        for elemArr in byRefElements {
                            if IsArrayOrErasedCarrierSymbol(elemArr) {
                                pendingEscapes.Add((elemArr, default(SyntaxNode?), tree))
                            }
                        }
                    }
                    if candidate is ArgumentSyntax argument && argument.Parent is BaseArgumentListSyntax {
                        EnqueueEscape(argument.Expression, owningModel, tree)
                        if !argument.RefKindKeyword.IsKind(SyntaxKind.None) && !argument.RefKindKeyword.IsKind(
                            SyntaxKind.InKeyword
                        ) &&
                            this.ByRefArgumentMayWrite(argument, owningModel) {
                            RecordCompilationByRef(argument.Expression)
                        }
                    } else if candidate is RefExpressionSyntax refExpr {
                        if !IsReadOnlyRefLocalInitializer(refExpr, owningModel) {
                            if TryGetLocalRefAliasDestination(refExpr, owningModel) is {} aliasLocal {
                                let byRefTargets = HashSet[ISymbol](SymbolEqualityComparer.Default)
                                let byRefElements = HashSet[ISymbol](SymbolEqualityComparer.Default)
                                RecordEnvelopeByRefTargets(refExpr.Expression, owningModel, byRefTargets, byRefElements)
                                for targetSym in byRefTargets {
                                    AddSymbolEdge(refAliasTargets, aliasLocal, targetSym)
                                }
                                for elemSym in byRefElements {
                                    AddSymbolEdge(elementRefAliasTargets, aliasLocal, elemSym)
                                }
                            } else {
                                RecordCompilationByRef(refExpr.Expression)
                            }
                        }
                    } else if candidate is InvocationExpressionSyntax{
                        Expression: MemberAccessExpressionSyntax receiverCall
                    } invocation {
                        EnqueueEscape(receiverCall.Expression, owningModel, tree)
                        if this.ByRefExtensionReceiverMayWrite(invocation, owningModel) {
                            RecordCompilationByRef(receiverCall.Expression)
                        }
                    } else if candidate is InvocationExpressionSyntax{
                        Expression: MemberBindingExpressionSyntax
                    } boundCall &&
                        this.ConditionalAccessReceiverSyntax(boundCall) is {} conditionalReceiver {
                        // `r?.M()` calls `M` on the receiver of its conditional access.
                        EnqueueEscapeAt(conditionalReceiver, boundCall, owningModel, tree)
                        if this.ByRefExtensionReceiverMayWrite(boundCall, owningModel) {
                            RecordCompilationByRef(conditionalReceiver)
                        }
                    }
                    // An increment or decrement writes its operator result into its operand.
                    if IncrementOperand(candidate) is {} incremented && candidate is ExpressionSyntax increment {
                        if Unparenthesize(incremented) is ElementAccessExpressionSyntax incrementedElement {
                            for arrRoot in EnumerateEnvelopeOperandSymbols(
                                GetEnvelopeExpressionOperation(incrementedElement.Expression, owningModel),
                                onInvocation: (call IOperation) -> elementCalls.Add((call, increment, tree))
                            ) {
                                if arrRoot is IPropertySymbol ||
                                    (arrRoot is IFieldSymbol arrField && !arrField.ContainingType.IsTupleType) {
                                    AddElemEntry(arrRoot, increment, tree)
                                }
                                // The same alias queues as an element assignment carry the operator result.
                                if arrRoot is IMethodSymbol || arrRoot is IPropertySymbol || arrRoot is ILocalSymbol {
                                    aliasElementWrites.Add((arrRoot, increment, tree))
                                }
                            }
                        } else if owningModel
                            .GetSymbolInfo(incremented)
                            .Symbol
                            ?.OriginalDefinition is {} incrementedTarget &&
                            (
                            incrementedTarget is IPropertySymbol ||
                                (
                                incrementedTarget is IFieldSymbol incrementedField &&
                                    !incrementedField.ContainingType.IsTupleType
                            )
                        ) {
                            AddWriteEntry(incrementedTarget, increment, incrementedTarget, tree)
                        }
                        if owningModel
                            .GetSymbolInfo(incremented)
                            .Symbol
                            ?.OriginalDefinition is ILocalSymbol{RefKind: RefKind.Ref} refAlias {
                            localAliasWrites.Add((refAlias, increment, tree))
                        }
                    }
                    // Every assignment form writes its target; a compound write stores its operator result.
                    if candidate is AssignmentExpressionSyntax assignment {
                        if Unparenthesize(assignment.Right) is RefExpressionSyntax {
                            continue
                        }
                        if (
                            assignment.Left is TupleExpressionSyntax || assignment.Left is DeclarationExpressionSyntax
                        ) &&
                            owningModel.GetOperation(assignment) is IDeconstructionAssignmentOperation deconstruct {
                            this.RecordDeconstructionAliasEdges(
                                deconstruct.Target,
                                deconstruct.Value,
                                (targetSym ISymbol, sourceSym ISymbol) -> AddSymbolEdge(
                                    aliasSources,
                                    targetSym,
                                    sourceSym
                                ),
                                (targetSym ISymbol, call IInvocationOperation) -> consumerCalls.Add((targetSym, call))
                            )
                            for entry in this.EnumerateDeconstructionTargetSymbols(deconstruct.Target) {
                                if !entry.IsArrayElement && entry.Symbol is ILocalSymbol{RefKind: RefKind.Ref} {
                                    localAliasWrites.Add((entry.Symbol, assignment, tree))
                                }
                                if entry.IsArrayElement && entry.Symbol is ILocalSymbol {
                                    aliasElementWrites.Add((entry.Symbol, assignment, tree))
                                }
                                if entry.Symbol is IPropertySymbol ||
                                    (
                                    entry.Symbol is IFieldSymbol entryField && !entryField.ContainingType.IsTupleType
                                ) {
                                    if entry.IsArrayElement {
                                        AddElemEntry(entry.Symbol, assignment, tree)
                                    } else {
                                        AddWriteEntry(entry.Symbol, assignment, entry.Symbol, tree)
                                    }
                                }
                            }
                            continue
                        }
                        if assignment.Left is ElementAccessExpressionSyntax elemAccess {
                            for arrRoot in EnumerateEnvelopeOperandSymbols(
                                GetEnvelopeExpressionOperation(elemAccess.Expression, owningModel),
                                onInvocation: (call IOperation) -> elementCalls.Add((call, assignment, tree))
                            ) {
                                if arrRoot is IPropertySymbol ||
                                    (arrRoot is IFieldSymbol arrField && !arrField.ContainingType.IsTupleType) {
                                    AddElemEntry(arrRoot, assignment, tree)
                                }
                                // An element write through an alias also writes every array that the alias can hold.
                                if arrRoot is IMethodSymbol || arrRoot is IPropertySymbol || arrRoot is ILocalSymbol {
                                    aliasElementWrites.Add((arrRoot, assignment, tree))
                                }
                            }
                            // Storing an array into an element makes the container hold that array.
                            if owningModel.GetOperation(assignment) is IAssignmentOperation elementStore {
                                for containerRoot in this.ArrayContainersOfSlot(elementStore.Target) {
                                    for inserted in EnumerateEnvelopeOperandSymbols(
                                        elementStore.Value,
                                        onInvocation: (call IOperation) -> consumerCalls.Add((containerRoot, call))
                                    ) {
                                        if IsArrayOrErasedCarrierSymbol(inserted) {
                                            AddSymbolEdge(aliasSources, containerRoot, inserted)
                                        }
                                    }
                                }
                            }
                        }
                        let target ISymbol? = owningModel.GetSymbolInfo(assignment.Left).Symbol?.OriginalDefinition
                        if target != nil && IsArrayOrErasedCarrierSymbol(target) {
                            let rhsOp = GetEnvelopeExpressionOperation(assignment.Right, owningModel)
                            for src in EnumerateEnvelopeOperandSymbols(
                                rhsOp,
                                onInvocation: (call IOperation) -> consumerCalls.Add((target, call))
                            ) {
                                if IsArrayOrErasedCarrierSymbol(src) {
                                    AddSymbolEdge(aliasSources, target, src)
                                }
                            }
                        }
                        if target is ILocalSymbol{RefKind: RefKind.Ref} {
                            localAliasWrites.Add((target, assignment, tree))
                        }
                        if target is IPropertySymbol ||
                            (target is IFieldSymbol targetField && !targetField.ContainingType.IsTupleType) {
                            AddWriteEntry(target!!, assignment, target!!, tree)
                        }
                    }
                }
            }
            // Issue #5964: bind returned formals to the actuals of each call. A new edge can make
            // an outer callee return its own formal, so repeat until no edge is new.
            var bindingChanged = true
            while bindingChanged {
                bindingChanged = false
                let roundSummaries = Dictionary[ISymbol, HashSet[int32]](SymbolEqualityComparer.Default)
                for binding in consumerCalls {
                    this.ForEachReturnedActual(
                        binding.Call,
                        aliasSources,
                        roundSummaries,
                        (actual ISymbol) -> {
                            if SymbolEqualityComparer.Default.Equals(binding.Consumer, actual) ||
                                (
                                aliasSources.TryGetValue(binding.Consumer, out var existing) && existing.Contains(
                                    actual,
                                    SymbolEqualityComparer.Default
                                )
                            ) {
                                return
                            }
                            AddSymbolEdge(aliasSources, binding.Consumer, actual)
                            bindingChanged = true
                        }
                    )
                }
            }
            let summaries = Dictionary[ISymbol, HashSet[int32]](SymbolEqualityComparer.Default)
            for escapeCall in escapeCalls {
                this.ForEachReturnedActual(
                    escapeCall.Call,
                    aliasSources,
                    summaries,
                    (actual ISymbol) -> pendingEscapes.Add((actual, escapeCall.Escape, escapeCall.Tree))
                )
            }
            for elementCall in elementCalls {
                this.ForEachReturnedActual(
                    elementCall.Call,
                    aliasSources,
                    summaries,
                    (actual ISymbol) -> {
                        if actual is IPropertySymbol ||
                            (actual is IFieldSymbol actualField && !actualField.ContainingType.IsTupleType) {
                            AddElemEntry(actual, elementCall.Assignment, elementCall.Tree)
                            aliasElementWrites.Add((actual, elementCall.Assignment, elementCall.Tree))
                        } else {
                            pendingEscapes.Add((actual, default(SyntaxNode?), elementCall.Tree))
                        }
                    }
                )
            }
            let ResolveRefAliasRoots = (seed ISymbol) -> {
                let targets = List[ISymbol]()
                let elemArrays = List[ISymbol]()
                let visited = HashSet[ISymbol](SymbolEqualityComparer.Default)
                let queue = Queue[ISymbol]()
                visited.Add(seed)
                queue.Enqueue(seed)
                while queue.Count != 0 {
                    let cur = queue.Dequeue()
                    if elementRefAliasTargets.TryGetValue(cur, out var elems) {
                        for arr in elems {
                            elemArrays.Add(arr)
                        }
                    }
                    if refAliasTargets.TryGetValue(cur, out var nexts) {
                        for nxt in nexts {
                            if visited.Add(nxt) {
                                targets.Add(nxt)
                                queue.Enqueue(nxt)
                            }
                        }
                    }
                }
                return (targets, elemArrays)
            }
            for write in localAliasWrites {
                let (targets, elemArrays) = ResolveRefAliasRoots(write.Alias)
                for target in targets {
                    if target is IPropertySymbol ||
                        (target is IFieldSymbol targetField && !targetField.ContainingType.IsTupleType) {
                        AddWriteEntry(target, write.Assignment, write.Alias, write.Tree)
                    } else if target is ILocalSymbol && IsArrayOrErasedCarrierSymbol(target) {
                        index.CapturedOrByRefArrayVariables.Add(target)
                    }
                }
                for arr in elemArrays {
                    if arr is IPropertySymbol ||
                        (arr is IFieldSymbol arrField && !arrField.ContainingType.IsTupleType) {
                        AddElemEntry(arr, write.Assignment, write.Tree)
                    } else if IsArrayOrErasedCarrierSymbol(arr) {
                        pendingEscapes.Add((arr, default(SyntaxNode?), write.Tree))
                    }
                }
            }
            for aliasEscape in pendingByRefAliases {
                let (targets, elemArrays) = ResolveRefAliasRoots(aliasEscape.Alias)
                for target in targets {
                    if target is IFieldSymbol {
                        index.ByRefFieldWrites.Add(target)
                    } else if target is ILocalSymbol && IsArrayOrErasedCarrierSymbol(target) {
                        index.CapturedOrByRefArrayVariables.Add(target)
                    }
                }
                for arr in elemArrays {
                    if IsArrayOrErasedCarrierSymbol(arr) {
                        pendingEscapes.Add((arr, default(SyntaxNode?), aliasEscape.Tree))
                    }
                }
            }
            let defaultObjectType = compilation.GetSpecialType(SpecialType.System_Object)
            let ownerCache = Dictionary[ISymbol, ISymbol?](SymbolEqualityComparer.Default)
            // Issue #5964: decide each escape effect at its own call site, because
            // arguments and callback bindings differ between calls to one callee.
            // A negative result never covers another escape. Only marked escapes
            // stop the walk: one marking pass marks every alias that the seed reaches.
            // A callable result node stands for each array that a call returns: a method or a
            // source property without backing storage. A callee local that only results return is
            // fresh for each call. These nodes are expanded to their sources but never marked.
            let resultNodes = Dictionary[ISymbol, bool](SymbolEqualityComparer.Default)
            let IsCallableResult = (symbol ISymbol) -> {
                if symbol is IMethodSymbol {
                    return true
                }
                if symbol is not IPropertySymbol resultProperty ||
                    resultProperty.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                    return false
                }
                if !resultNodes.TryGetValue(resultProperty, out var computed) {
                    computed = !resultProperty
                        .ContainingType
                        .GetMembers()
                        .OfType[IFieldSymbol]()
                        .Any(
                        (f IFieldSymbol) -> SymbolEqualityComparer.Default.Equals(f.AssociatedSymbol, resultProperty)
                    )
                    resultNodes[resultProperty] = computed
                }
                return computed
            }
            // A local is shared when storage that outlives one call can hold it: a non-local storage
            // edge, a capture or by-ref use, or a local that is itself shared. Local-only chains
            // inside one call stay fresh.
            let sharedLocals = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let sharedQueue = Queue[ISymbol]()
            let ShareLocal = (local ISymbol) -> {
                if local is ILocalSymbol && sharedLocals.Add(local) {
                    sharedQueue.Enqueue(local)
                }
            }
            for captured in index.CapturedOrByRefArrayVariables {
                ShareLocal(captured)
            }
            for entry in aliasSources {
                if entry.Key is ILocalSymbol {
                    continue
                }
                let returned = if returnedSources.TryGetValue(entry.Key, out var returnedSet) {
                    returnedSet
                } else {
                    default(HashSet[ISymbol]?)
                }
                for src in entry.Value {
                    if returned == nil || !returned.Contains(src) {
                        ShareLocal(src)
                    }
                }
            }
            while sharedQueue.Count != 0 {
                if aliasSources.TryGetValue(sharedQueue.Dequeue(), out var heldSources) {
                    for src in heldSources {
                        ShareLocal(src)
                    }
                }
            }
            // One freshness rule for every alias walk: a fresh node passes freshness to an unshared local.
            let IsFreshLocal = (symbol ISymbol) -> symbol is ILocalSymbol && !sharedLocals.Contains(symbol)
            for elemWrite in aliasElementWrites {
                let visited = HashSet[ISymbol](SymbolEqualityComparer.Default)
                let fresh = HashSet[ISymbol](SymbolEqualityComparer.Default)
                let queue = Queue[ISymbol]()
                visited.Add(elemWrite.Root)
                queue.Enqueue(elemWrite.Root)
                while queue.Count != 0 {
                    let cur = queue.Dequeue()
                    let curFresh = IsCallableResult(cur) || fresh.Contains(cur)
                    if aliasSources.TryGetValue(cur, out var sources) {
                        for src in sources {
                            if visited.Add(src) {
                                queue.Enqueue(src)
                                if curFresh && IsFreshLocal(src) {
                                    // A write through one call result does not reach another call's array.
                                    fresh.Add(src)
                                } else if elemWrite.Assignment is AssignmentExpressionSyntax{
                                    Left: TupleExpressionSyntax or DeclarationExpressionSyntax
                                } {
                                    // A deconstruction value is paired by target symbol, so each source
                                    // of a deconstructed alias element escapes instead.
                                    if IsArrayOrErasedCarrierSymbol(src) {
                                        pendingEscapes.Add((src, default(SyntaxNode?), elemWrite.Tree))
                                    }
                                } else if src is IPropertySymbol ||
                                    src is ILocalSymbol ||
                                    (src is IFieldSymbol srcField && !srcField.ContainingType.IsTupleType) {
                                    AddElemEntry(src, elemWrite.Assignment, elemWrite.Tree)
                                }
                            }
                        }
                    }
                }
            }
            let expandedResults = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let MarkEscaped = (symbol ISymbol, fromResult bool) -> if IsCallableResult(symbol) ||
                (fromResult && IsFreshLocal(symbol)) {
                expandedResults.Add(symbol)
            } else {
                index.ArrayContentEscapes.Add(symbol)
            }
            for escape in pendingEscapes {
                if index.ArrayContentEscapes.Contains(escape.Symbol) ||
                    (IsCallableResult(escape.Symbol) && expandedResults.Contains(escape.Symbol)) {
                    continue
                }
                using let escapeModelScope = this.context.UseSemanticModelFor(escape.Tree, compilation)
                let escapeModel = this.context.SemanticModel
                // A container of arrays stands for its contained arrays, so the effect uses the innermost element type.
                var seedArrayType = ObliviousNullabilityAnalyzer.SymbolDeclaredType(escape.Symbol) as IArrayTypeSymbol
                while seedArrayType?.ElementType is IArrayTypeSymbol innerArrayType {
                    seedArrayType = innerArrayType
                }
                let seedElementType = seedArrayType?.ElementType ?? defaultObjectType
                if !this.InvocationMayMutateOrAliasArray(escape.Call, seedElementType, escapeModel) {
                    continue
                }
                let queue = Queue[ISymbol]()
                MarkEscaped(escape.Symbol, false)
                queue.Enqueue(escape.Symbol)
                while queue.Count != 0 {
                    let current = queue.Dequeue()
                    if aliasSources.TryGetValue(current, out var sources) {
                        for src in sources {
                            CompilationMeasurements.Count("translation.cross_project_envelope_alias_edge_visits")
                            if MarkEscaped(src, expandedResults.Contains(current)) {
                                queue.Enqueue(src)
                            }
                        }
                    }
                    let fallbackOwner = ObliviousNullabilityAnalyzer.GetArrayStorageOwner(
                        current,
                        escapeModel,
                        HashSet[ISymbol](SymbolEqualityComparer.Default),
                        allowReferenceUpcasts: true,
                        resolvedCache: ownerCache
                    )
                        ?.OriginalDefinition
                    if fallbackOwner != nil && !SymbolEqualityComparer.Default.Equals(fallbackOwner, current) {
                        CompilationMeasurements.Count("translation.cross_project_envelope_alias_edge_visits")
                        if MarkEscaped(fallbackOwner, expandedResults.Contains(current)) {
                            queue.Enqueue(fallbackOwner)
                        }
                    }
                }
            }
            return index
        }

        private func MemberReceivesNullableWriteInCompilation(member ISymbol, state EnvelopeQueryState) bool {
            let compilationIndex = this.GetEnvelopeCompilationIndex(state)
            let canonical = member.OriginalDefinition
            if compilationIndex.ByRefFieldWrites.Contains(canonical) {
                return true
            }
            let writes = compilationIndex.Writes
            if !writes.TryGetValue(canonical, out var entries) {
                return false
            }
            let compilation = this.context.Compilation
            for entry in entries {
                using let modelScope = this.context.UseSemanticModelFor(entry.Tree, compilation)
                let owningModel = this.context.SemanticModel
                if this.AssignmentWriteToSymbolMayBeNull(entry.Assignment, entry.TargetSymbol, owningModel, state) {
                    return true
                }
            }
            return false
        }

        // Issue #5964: detects CLR default-null initialization on consumer fields and
        // auto-properties that lack both an inline initializer and definite non-null
        // postcondition assignment across every normal exit of every constructor
        // (following `: this(...)` chains).
        private func MemberMayObserveClrDefaultNull(member ISymbol, state EnvelopeQueryState) bool {
            let declaredType = ObliviousNullabilityAnalyzer.SymbolDeclaredType(member)
            if !this.TypeMayBeDefaultNull(declaredType) {
                return false
            }
            var setterBackedProperty IPropertySymbol? = nil
            // A required member is set by the object initializer after the constructor runs, so
            // only constructor reads before initialization can observe its default (#5964).
            var initializedAfterConstruction = false
            switch member {
                case field is IFieldSymbol {
                    if field.IsImplicitlyDeclared && field.AssociatedSymbol is IPropertySymbol associatedProperty {
                        if associatedProperty.IsAbstract ||
                            associatedProperty.IsExtern ||
                            associatedProperty.IsIndexer {
                            return false
                        }
                        if !associatedProperty.IsStatic &&
                            associatedProperty.ContainingType?.TypeKind == TypeKind.Struct {
                            return true
                        }
                        for part in EnumeratePropertyParts(associatedProperty) {
                            for reference in part.DeclaringSyntaxReferences {
                                if reference.GetSyntax() is PropertyDeclarationSyntax{
                                    Initializer: {} backingInit
                                } backingDecl &&
                                    this.InitializerProvesMember(associatedProperty, backingDecl, backingInit.Value) {
                                    return false
                                }
                            }
                        }
                        let setterInitializesBacking = this.PropertySetterDefinitelyAssignsBackingField(
                            associatedProperty,
                            field.OriginalDefinition,
                            state
                        )
                        if associatedProperty.IsRequired && setterInitializesBacking {
                            initializedAfterConstruction = true
                        }
                        if setterInitializesBacking {
                            setterBackedProperty = associatedProperty.OriginalDefinition
                        }
                    } else {
                        if field.IsConst ||
                            field.IsImplicitlyDeclared ||
                            field.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                            return false
                        }
                        if !field.IsStatic && field.ContainingType.TypeKind == TypeKind.Struct {
                            return true
                        }
                        if field.IsRequired {
                            initializedAfterConstruction = true
                        }
                        for reference in field.DeclaringSyntaxReferences {
                            if reference.GetSyntax() is VariableDeclaratorSyntax{Initializer: {} fieldInit} fieldDecl &&
                                this.InitializerProvesMember(field, fieldDecl, fieldInit.Value) {
                                return false
                            }
                        }
                    }
                }
                case property is IPropertySymbol {
                    if property.IsAbstract || property.IsExtern || property.IsIndexer {
                        return false
                    }
                    if IsSynthesizedParameterBackedProperty(property) {
                        return property.ContainingType?.TypeKind == TypeKind.Struct
                    }
                    var isAutoProperty = false
                    var hasInitializer = false
                    for part in EnumeratePropertyParts(property) {
                        for reference in part.DeclaringSyntaxReferences {
                            if reference.GetSyntax() is PropertyDeclarationSyntax propDecl {
                                if propDecl.Initializer is {} propInit && this.InitializerProvesMember(
                                    property,
                                    propDecl,
                                    propInit.Value
                                ) {
                                    hasInitializer = true
                                }
                                // A partial definition's bodyless accessors are signatures;
                                // the implementing part decides automatic storage.
                                if !part.IsPartialDefinition &&
                                    propDecl.ExpressionBody == nil &&
                                    propDecl.AccessorList != nil &&
                                    propDecl.AccessorList!!.Accessors.Any(
                                    (a AccessorDeclarationSyntax) -> a.IsKind(SyntaxKind.GetAccessorDeclaration) &&
                                        a.Body == nil &&
                                        a.ExpressionBody == nil
                                ) {
                                    isAutoProperty = true
                                }
                            }
                        }
                    }
                    if !isAutoProperty {
                        return false
                    }
                    // An automatic getter with a custom setter reads a backing field that only a
                    // proven setter initializes. The backing-field query owns that proof.
                    if property.SetMethod is {} customSetter && customSetter.DeclaringSyntaxReferences.Any(
                        (r SyntaxReference) -> r.GetSyntax() is AccessorDeclarationSyntax customAccessor &&
                            (customAccessor.Body != nil || customAccessor.ExpressionBody != nil)
                    ) &&
                        property
                        .ContainingType
                        .GetMembers()
                        .OfType[IFieldSymbol]()
                        .FirstOrDefault(
                        (f IFieldSymbol) -> SymbolEqualityComparer.Default.Equals(
                            f.AssociatedSymbol,
                            property.OriginalDefinition
                        )
                    ) is {} backingField {
                        return this.MemberMayObserveClrDefaultNull(backingField, state)
                    }
                    if !property.IsStatic && property.ContainingType.TypeKind == TypeKind.Struct {
                        return true
                    }
                    if hasInitializer {
                        return false
                    }
                    if property.IsRequired {
                        initializedAfterConstruction = true
                    }
                }
                default {
                    return false
                }
            }
            let containingType = member.ContainingType
            if containingType == nil {
                return false
            }
            let canonical = member.OriginalDefinition
            if member.IsStatic {
                let staticCtors = containingType.StaticConstructors
                if staticCtors.IsDefaultOrEmpty || this.EarlierStaticInitializersMayExposeMember(
                    canonical,
                    setterBackedProperty,
                    nil
                ) {
                    return true
                }
                for ctor in staticCtors {
                    if ctor.IsImplicitlyDeclared || !this.ConstructorDefinitelyAssignsMember(
                        ctor,
                        canonical,
                        state,
                        HashSet[IMethodSymbol](SymbolEqualityComparer.Default),
                        setterBackedProperty
                    ) {
                        return true
                    }
                }
                return false
            }
            if containingType.TypeKind == TypeKind.Struct {
                return true
            }
            let ctors = containingType.InstanceConstructors
            if ctors.IsDefaultOrEmpty {
                return true
            }
            var checkedNonCopyCtor = false
            // The object initializer of a required member runs after the whole constructor chain,
            // so every source-derived constructor can read the member or must set it (#5964).
            let constructions = List[IMethodSymbol](ctors)
            let constructedTypes = List[INamedTypeSymbol]()
            constructedTypes.Add(containingType.OriginalDefinition)
            if initializedAfterConstruction &&
                this
                .GetEnvelopeCompilationIndex(state)
                .DerivedSourceTypes
                .TryGetValue(containingType.OriginalDefinition, out var derivedTypes) {
                for derived in derivedTypes {
                    constructions.AddRange(derived.InstanceConstructors)
                    constructedTypes.Add(derived)
                }
            }
            if initializedAfterConstruction && this.ObjectInitializersMayExposeBeforeStore(
                constructedTypes,
                canonical,
                setterBackedProperty,
                state
            ) {
                return true
            }
            for ctor in constructions {
                // Record classes synthesize an implicit copy constructor that copies
                // an already-initialized instance rather than leaving fields default-null.
                let constructedType = ctor.ContainingType
                if constructedType.IsRecord &&
                    ctor.IsImplicitlyDeclared &&
                    ctor.Parameters.Length == 1 &&
                    SymbolEqualityComparer.Default.Equals(ctor.Parameters[0].Type, constructedType) {
                    continue
                }
                checkedNonCopyCtor = true
                // A `[SetsRequiredMembers]` constructor replaces the object initializer.
                let requireExit = !initializedAfterConstruction || ctor.GetAttributes().Any(
                    (a AttributeData) -> a.AttributeClass?.Name == "SetsRequiredMembersAttribute"
                )
                // An implicit constructor runs only its base constructor, which can call a hook.
                if ctor.IsImplicitlyDeclared {
                    if requireExit {
                        return true
                    }
                    let implicitBase = constructedType
                        .BaseType
                        ?.InstanceConstructors
                        .FirstOrDefault((c IMethodSymbol) -> c.Parameters.IsEmpty)
                    if implicitBase == nil || this.MemberCallSummary(
                        implicitBase,
                        canonical,
                        setterBackedProperty,
                        state
                    ) < 0 {
                        return true
                    }
                    continue
                }
                if !this.ConstructorDefinitelyAssignsMember(
                    ctor,
                    canonical,
                    state,
                    HashSet[IMethodSymbol](SymbolEqualityComparer.Default),
                    setterBackedProperty,
                    requireExit
                ) {
                    return true
                }
            }
            return !checkedNonCopyCtor
        }

        // Issue #5964: an object initializer runs its member writes in order after the constructor.
        // A setter, getter, or collection `Add` before the required member store can read its default.
        private func ObjectInitializersMayExposeBeforeStore(
            constructedTypes List[INamedTypeSymbol],
            member ISymbol,
            setterBackedProperty IPropertySymbol?,
            state EnvelopeQueryState
        ) bool {
            let compilationIndex = this.GetEnvelopeCompilationIndex(state)
            let MatchesMember = (target IOperation) -> this.DeconstructionElementMatchesSymbol(
                target,
                member,
                ownReceiverOnly: true
            ) ||
                (
                setterBackedProperty != nil && this.DeconstructionElementMatchesSymbol(
                    target,
                    setterBackedProperty,
                    ownReceiverOnly: true
                )
            )
            for constructedType in constructedTypes {
                if !compilationIndex.ObjectInitializers.TryGetValue(constructedType, out var creations) {
                    continue
                }
                for entry in creations {
                    using let modelScope = this.context.UseSemanticModelFor(entry.Tree, this.context.Compilation)
                    if this
                        .context
                        .SemanticModel
                        .GetOperation(entry.Creation) is not IObjectCreationOperation creation {
                        continue
                    }
                    if creation.Initializer is not{} initializer {
                        continue
                    }
                    // A `[SetsRequiredMembers]` constructor has its own exit requirement.
                    if creation
                        .Constructor
                        ?.GetAttributes()
                        .Any((a AttributeData) -> a.AttributeClass?.Name == "SetsRequiredMembersAttribute") == true {
                        continue
                    }
                    let visiting = HashSet[ISymbol](SymbolEqualityComparer.Default)
                    for init in initializer.Initializers {
                        // The member store runs its own setter first, as a constructor write does.
                        // Each setter uses the same accessor graph summary as a constructor write.
                        if init is ISimpleAssignmentOperation{Target: IPropertyReferenceOperation writtenProperty} &&
                            writtenProperty.Property.SetMethod is {} initializerSetter &&
                            this.MemberCallSummary(initializerSetter, member, setterBackedProperty, state) < 0 {
                            return true
                        }
                        if init is ISimpleAssignmentOperation stored && MatchesMember(stored.Target) {
                            break
                        }
                        let callback IMethodSymbol? = switch init {
                            case ISimpleAssignmentOperation: default(IMethodSymbol?)
                            case nested is IMemberInitializerOperation: (
                                nested.InitializedMember as IPropertyReferenceOperation
                            )
                                ?.Property
                                .GetMethod
                            case add is IInvocationOperation: add.TargetMethod
                            default: default(IMethodSymbol?)
                        }
                        if callback != nil && this.MethodMayExposeMemberBeforeInit(
                            callback,
                            member,
                            setterBackedProperty,
                            visiting
                        ) {
                            return true
                        }
                    }
                }
            }
            return false
        }

        // Issue #5964: a static initializer proves its member only when it can read no own static
        // state that may still be default. The shared reachability walk decides each state.
        // A static member that an earlier declaration in the same file initializes is set.
        private func InitializerProvesMember(member ISymbol, declaration SyntaxNode, value ExpressionSyntax) bool {
            // Instance initializers run after the static initialization of their type. A
            // construction during that static initialization is checked for the static member.
            let ownType = member.ContainingType?.OriginalDefinition
            if ownType == nil || !member.IsStatic {
                return true
            }
            if this.EarlierStaticInitializersMayExposeMember(member, nil, declaration) {
                return false
            }
            using let modelScope = this.context.UseSemanticModelForSymbol(value.SyntaxTree, member)
            if modelScope == nil || this.context.SemanticModel.GetOperation(value) is not{} valueOp {
                return false
            }
            for typeMember in ownType.GetMembers() {
                if typeMember is not IFieldSymbol{IsStatic: true, IsConst: false} field {
                    continue
                }
                // An auto-property is the source name of its backing field.
                let ownState ISymbol? = if field.IsImplicitlyDeclared {
                    field.AssociatedSymbol as IPropertySymbol
                } else {
                    field
                }
                if ownState == nil {
                    continue
                }
                if ownState.DeclaringSyntaxReferences.Any(
                    (r SyntaxReference) -> r.SyntaxTree == declaration.SyntaxTree &&
                        r.Span.End <= declaration.SpanStart &&
                        r.GetSyntax() is VariableDeclaratorSyntax{Initializer: not nil} or
                        PropertyDeclarationSyntax{Initializer: not nil}
                ) {
                    continue
                }
                this.OperationTransfersMemberState(
                    valueOp,
                    false,
                    ownState,
                    nil,
                    nil,
                    HashSet[ISymbol](SymbolEqualityComparer.Default),
                    true,
                    nil,
                    nil,
                    out var exposed
                )
                if exposed {
                    return false
                }
            }
            return true
        }

        private func PropertySetterDefinitelyAssignsBackingField(
            property IPropertySymbol,
            backingField ISymbol,
            state EnvelopeQueryState
        ) bool {
            let canonicalProp = property.OriginalDefinition
            if (canonicalProp.IsVirtual || canonicalProp.IsOverride) &&
                !canonicalProp.IsSealed &&
                canonicalProp.ContainingType?.IsSealed != true {
                return false
            }
            if state.VerifiedBackingSetters.TryGetValue(canonicalProp, out var cached) {
                return cached
            }
            if !state.CheckingBackingSetters.Add(canonicalProp) {
                return false
            }
            var result = false
            let setMethod = canonicalProp.SetMethod
            if setMethod != nil {
                let valueParam = if setMethod.Parameters.Length > 0 {
                    setMethod.Parameters[setMethod.Parameters.Length - 1].OriginalDefinition
                } else {
                    default(IParameterSymbol?)
                }
                for reference in setMethod.DeclaringSyntaxReferences {
                    if reference.GetSyntax() is AccessorDeclarationSyntax accessorDecl {
                        if accessorDecl.Body == nil && accessorDecl.ExpressionBody == nil {
                            result = true
                            break
                        }
                        using let modelScope = this.context.UseSemanticModelForSymbol(
                            accessorDecl.SyntaxTree,
                            setMethod
                        )
                        if modelScope == nil {
                            continue
                        }
                        var graph ControlFlowGraph? = nil
                        try {
                            graph = this.CreateControlFlowGraph(accessorDecl)
                        } catch (ArgumentException) {
                            graph = nil
                        }
                        if graph != nil && this.ControlFlowGraphDefinitelyAssignsMemberNonNull(
                            graph,
                            backingField,
                            state,
                            this.context.SemanticModel,
                            nonNullParameter: valueParam
                        ) {
                            result = true
                            break
                        }
                    }
                }
            }
            state.CheckingBackingSetters.Remove(canonicalProp)
            state.VerifiedBackingSetters[canonicalProp] = result
            return result
        }

        private func ConstructorDefinitelyAssignsMember(
            ctor IMethodSymbol,
            member ISymbol,
            state EnvelopeQueryState,
            visited HashSet[IMethodSymbol],
            setterBackedProperty IPropertySymbol? = nil,
            requireExit bool = true
        ) bool {
            let canonicalCtor = ctor.OriginalDefinition
            if !visited.Add(canonicalCtor) {
                return false
            }
            var hasBody = false
            for reference in canonicalCtor.DeclaringSyntaxReferences {
                let syntax = reference.GetSyntax()
                if syntax is not ConstructorDeclarationSyntax ctorDecl {
                    continue
                }
                hasBody = true
                using let modelScope = this.context.UseSemanticModelForSymbol(syntax.SyntaxTree, canonicalCtor)
                if modelScope == nil {
                    continue
                }
                let owningModel = this.context.SemanticModel
                // Without an exit requirement, the graph checks the chained call as an own call.
                if requireExit && ctorDecl.Initializer is {} ctorInit && ctorInit.IsKind(
                    SyntaxKind.ThisConstructorInitializer
                ) &&
                    owningModel.GetSymbolInfo(ctorInit).Symbol is IMethodSymbol chainedCtor &&
                    this.ConstructorDefinitelyAssignsMember(chainedCtor, member, state, visited, setterBackedProperty) {
                    return true
                }
                var graph ControlFlowGraph? = nil
                try {
                    graph = this.CreateControlFlowGraph(ctorDecl)
                } catch (ArgumentException) {
                    graph = nil
                }
                if graph != nil {
                    return this.ControlFlowGraphDefinitelyAssignsMemberNonNull(
                        graph,
                        member,
                        state,
                        owningModel,
                        setterBackedProperty: setterBackedProperty,
                        checkReadsBeforeInit: true,
                        requireExit: requireExit
                    )
                }
            }
            // A primary constructor has no body that can read the member. Its base call can.
            return !requireExit &&
                !hasBody &&
                canonicalCtor.ContainingType.BaseType?.SpecialType is SpecialType.System_Object or
                SpecialType.System_ValueType
        }

        // Forward MUST-be-non-null fixed-point over Roslyn's constructor ControlFlowGraph:
        // handles exhaustive switches, if/else, goto/labels, throw vs normal returns,
        // try/catch/finally regions, and reads or `this` escapes prior to definite
        // initialization in one shared control-flow pass (#5964).
        private func ControlFlowGraphDefinitelyAssignsMemberNonNull(
            graph ControlFlowGraph,
            member ISymbol,
            state EnvelopeQueryState,
            model SemanticModel,
            setterBackedProperty IPropertySymbol? = nil,
            nonNullParameter IParameterSymbol? = nil,
            checkReadsBeforeInit bool = false,
            requireExit bool = true
        ) bool {
            let blockCount = graph.Blocks.Length
            if blockCount == 0 {
                return false
            }
            let reachable = Enumerable.Repeat(false, blockCount).ToArray()
            let inNonNull = Enumerable.Repeat(true, blockCount).ToArray()
            let entryOrdinal = graph.Blocks[0].Ordinal
            reachable[entryOrdinal] = true
            inNonNull[entryOrdinal] = false

            let tryCatchEdges = List[(TryEntry int32, CatchEntry int32)]()
            let regionStack = Stack[ControlFlowRegion]()
            regionStack.Push(graph.Root)
            while regionStack.Count != 0 {
                let region = regionStack.Pop()
                if region.Kind == ControlFlowRegionKind.TryAndCatch && region.NestedRegions.Length >= 2 {
                    let tryEntry = region.NestedRegions[0].FirstBlockOrdinal
                    for var r = 1; r < region.NestedRegions.Length; r++ {
                        let handler = region.NestedRegions[r]
                        if handler.Kind == ControlFlowRegionKind.Catch ||
                            handler.Kind == ControlFlowRegionKind.FilterAndHandler {
                            tryCatchEdges.Add((tryEntry, handler.FirstBlockOrdinal))
                        }
                    }
                }
                for nested in region.NestedRegions {
                    regionStack.Push(nested)
                }
            }

            let captureIsOwnMember = HashSet[CaptureId]()
            let MatchesOwnMember = (target IOperation?) -> {
                if target == nil {
                    return false
                }
                var cur = target
                while cur is IConversionOperation conv && conv.OperatorMethod == nil && !conv.IsTryCast {
                    cur = conv.Operand
                }
                if cur is IFlowCaptureReferenceOperation capRef && captureIsOwnMember.Contains(capRef.Id) {
                    return true
                }
                return this.DeconstructionElementMatchesSymbol(cur, member, ownReceiverOnly: true) ||
                    (
                    setterBackedProperty != nil && this.DeconstructionElementMatchesSymbol(
                        cur,
                        setterBackedProperty,
                        ownReceiverOnly: true
                    )
                )
            }
            let ValueMayBeNull = (val IOperation?) -> {
                if nonNullParameter != nil {
                    var cur = val
                    while cur is IConversionOperation conv && conv.OperatorMethod == nil && !conv.IsTryCast {
                        cur = conv.Operand
                    }
                    if cur is IParameterReferenceOperation paramRef && SymbolEqualityComparer.Default.Equals(
                        paramRef.Parameter.OriginalDefinition,
                        nonNullParameter
                    ) {
                        return false
                    }
                }
                return this.OperationEnvelopeMayBeNull(val, model, state)
            }
            let BranchTestsOwnMemberNull = (branchValue IOperation?) -> switch branchValue {
                case isNull is IIsNullOperation: MatchesOwnMember(isNull.Operand)
                // An overloaded equality operator is a call, not a null test.
                case bin is IBinaryOperation when bin.OperatorKind == BinaryOperatorKind.Equals &&
                    bin.OperatorMethod == nil:
                (MatchesOwnMember(bin.LeftOperand) && IsDefinitelyNullOperation(bin.RightOperand)) ||
                    (MatchesOwnMember(bin.RightOperand) && IsDefinitelyNullOperation(bin.LeftOperand))
                default: false
            }
            let BranchTestsOwnMemberNotNull = (branchValue IOperation?) -> switch branchValue {
                case bin is IBinaryOperation when bin.OperatorKind == BinaryOperatorKind.NotEquals &&
                    bin.OperatorMethod == nil:
                (MatchesOwnMember(bin.LeftOperand) && IsDefinitelyNullOperation(bin.RightOperand)) ||
                    (MatchesOwnMember(bin.RightOperand) && IsDefinitelyNullOperation(bin.LeftOperand))
                default: false
            }

            // A member store transfers the state at its storage point in evaluation order (#5964).
            let StoreMember = (store IOperation, current bool) -> {
                if store is IDeconstructionAssignmentOperation deconstruct {
                    let cls = this.ClassifyOwnMemberDeconstruction(
                        deconstruct.Target,
                        deconstruct.Value,
                        member,
                        state,
                        model
                    )
                    return if cls > 0 {
                        true
                    } else if cls < 0 {
                        false
                    } else {
                        current
                    }
                }
                let value = switch store {
                    case simple is ISimpleAssignmentOperation: simple.Value
                    case coal is ICoalesceAssignmentOperation: coal.Value
                    default: default(IOperation?)
                }
                if value == nil {
                    // A by-reference argument keeps the state when the callee cannot write it.
                    return store is IArgumentOperation{Syntax: ArgumentSyntax refArgument} &&
                        !this.ByRefArgumentMayWrite(refArgument, model) && current
                }
                let savedCutoff = state.CutoffDepth
                state.CutoffDepth = int32.MaxValue
                let rhsMayBeNull = ValueMayBeNull(value)
                let rhsCutoff = state.CutoffDepth
                state.CutoffDepth = Math.Min(savedCutoff, rhsCutoff)
                let proves = !rhsMayBeNull && rhsCutoff == int32.MaxValue
                return proves || (store is ICoalesceAssignmentOperation && current)
            }

            // A chained constructor or an own accessor call gets one graph summary (#5964).
            let callSummaries = Dictionary[IMethodSymbol, int32](SymbolEqualityComparer.Default)
            let CallSummary = (callee IMethodSymbol) -> {
                let canonicalCallee = callee.OriginalDefinition
                if !callSummaries.TryGetValue(canonicalCallee, out var known) {
                    // A recursive accessor stays conservative while its own summary is open.
                    callSummaries[canonicalCallee] = -1
                    known = this.MemberCallSummary(canonicalCallee, member, setterBackedProperty, state)
                    callSummaries[canonicalCallee] = known
                }
                return known
            }
            var exposedBeforeInit = false
            let visiting = HashSet[ISymbol](SymbolEqualityComparer.Default)
            // Every pass uses this one ordered transfer. The exposure pass also checks each
            // read, call, and escape against the state at that point (#5964).
            let TransferOps = (block BasicBlock, start bool, checkExposure bool) -> {
                var assigned = start
                for var i = 0; i <= block.Operations.Length; i++ {
                    let op = if i < block.Operations.Length {
                        block.Operations[i]
                    } else {
                        block.BranchValue
                    }
                    if op == nil {
                        continue
                    }
                    assigned = this.OperationTransfersMemberState(
                        op,
                        assigned,
                        member,
                        setterBackedProperty,
                        captureIsOwnMember,
                        visiting,
                        checkExposure,
                        StoreMember,
                        CallSummary,
                        out var exposed
                    )
                    if exposed {
                        exposedBeforeInit = true
                        break
                    }
                }
                return assigned
            }
            let TransferBlock = (block BasicBlock, start bool) -> TransferOps(block, start, false)

            // A null test of the member proves it on the branch where the test fails. Every pass,
            // including finally regions, uses this one edge transfer (#5964).
            let RefineBranch = (block BasicBlock, outVal bool, conditional bool) -> {
                if block.BranchValue == nil {
                    return outVal
                }
                let testsNull = BranchTestsOwnMemberNull(block.BranchValue)
                let testsNotNull = !testsNull && BranchTestsOwnMemberNotNull(block.BranchValue)
                let takenWhenTrue = (block.ConditionKind == ControlFlowConditionKind.WhenTrue) == conditional
                return outVal ||
                    (
                    block.ConditionKind != ControlFlowConditionKind.None &&
                        ((testsNull && !takenWhenTrue) || (testsNotNull && takenWhenTrue))
                )
            }
            let BranchState = (block BasicBlock, inVal bool, branch ControlFlowBranch) -> RefineBranch(
                block,
                TransferBlock(block, inVal),
                object.ReferenceEquals(branch, block.ConditionalSuccessor)
            )
            let PropagateBranch = (branch ControlFlowBranch?, outVal bool) -> {
                if branch == nil || branch.Destination == nil || branch.Semantics == ControlFlowBranchSemantics.Throw {
                    return false
                }
                var transferred = outVal
                for finallyRegion in branch.FinallyRegions {
                    transferred = this.TransferEnvelopeFinallyRegion(
                        graph,
                        finallyRegion,
                        transferred,
                        TransferBlock,
                        BranchState
                    )
                }
                let dest = branch.Destination!!.Ordinal
                var changed = false
                if !reachable[dest] {
                    reachable[dest] = true
                    inNonNull[dest] = transferred
                    changed = true
                } else if inNonNull[dest] && !transferred {
                    inNonNull[dest] = false
                    changed = true
                }
                return changed
            }

            var changed = true
            while changed {
                changed = false
                for var ord = 0; ord < blockCount; ord++ {
                    if !reachable[ord] {
                        continue
                    }
                    let block = graph.Blocks[ord]
                    let outVal = TransferBlock(block, inNonNull[ord])
                    let fallThroughVal = RefineBranch(block, outVal, false)
                    let conditionalVal = RefineBranch(block, outVal, true)
                    if PropagateBranch(block.FallThroughSuccessor, fallThroughVal) {
                        changed = true
                    }
                    if PropagateBranch(block.ConditionalSuccessor, conditionalVal) {
                        changed = true
                    }
                }
                for edge in tryCatchEdges {
                    if !reachable[edge.TryEntry] {
                        continue
                    }
                    let catchIn = inNonNull[edge.TryEntry]
                    if !reachable[edge.CatchEntry] {
                        reachable[edge.CatchEntry] = true
                        inNonNull[edge.CatchEntry] = catchIn
                        changed = true
                    } else if inNonNull[edge.CatchEntry] && !catchIn {
                        inNonNull[edge.CatchEntry] = false
                        changed = true
                    }
                }
            }

            var exitOk = false
            for block in graph.Blocks {
                if block.Kind == BasicBlockKind.Exit {
                    exitOk = !reachable[block.Ordinal] || inNonNull[block.Ordinal]
                    break
                }
            }
            if requireExit && !exitOk {
                return false
            }
            if !checkReadsBeforeInit {
                return true
            }
            let TryRegionMustState = (finallyRegion ControlFlowRegion) -> {
                let enclosing = finallyRegion.EnclosingRegion
                if enclosing == nil || enclosing.NestedRegions.IsEmpty {
                    return false
                }
                let tryRegion = enclosing.NestedRegions[0]
                var must = true
                for var tryOrd = tryRegion.FirstBlockOrdinal; tryOrd <= tryRegion.LastBlockOrdinal; tryOrd++ {
                    if reachable[tryOrd] {
                        must = must && inNonNull[tryOrd]
                    }
                }
                return must
            }
            let CheckBlockExposure = (blk BasicBlock, startAssigned bool) -> {
                if !exposedBeforeInit {
                    TransferOps(blk, startAssigned, true)
                }
            }
            for var ord = 0; ord < blockCount && !exposedBeforeInit; ord++ {
                if !reachable[ord] {
                    continue
                }
                let block = graph.Blocks[ord]
                CheckBlockExposure(block, inNonNull[ord])
                if exposedBeforeInit {
                    return false
                }
                for successor in[]ControlFlowBranch? {block.FallThroughSuccessor, block.ConditionalSuccessor} {
                    if successor == nil {
                        continue
                    }
                    var state = BranchState(block, inNonNull[ord], successor)
                    for finallyRegion in successor.FinallyRegions {
                        // An exception in the try region can enter the finally region from any
                        // try state, so exposure checks start from the weakest one.
                        this.TransferEnvelopeFinallyRegion(
                            graph,
                            finallyRegion,
                            state && TryRegionMustState(finallyRegion),
                            TransferBlock,
                            BranchState,
                            CheckBlockExposure
                        )
                        if exposedBeforeInit {
                            return false
                        }
                        state = this.TransferEnvelopeFinallyRegion(
                            graph,
                            finallyRegion,
                            state,
                            TransferBlock,
                            BranchState
                        )
                    }
                }
            }
            return !exposedBeforeInit
        }

        // Issue #5964: a type whose constructors run no member of the new instance: `object`,
        // `System.ValueType`, and the trusted framework `System.EventArgs`.
        // ponytail: exact symbol list; add a framework type only with evidence that its constructors
        // call no virtual or interface member.
        private func IsCallbackFreeBaseConstructorOwner(type INamedTypeSymbol?) bool -> type != nil &&
            (
            type.SpecialType == SpecialType.System_Object ||
                type.SpecialType == SpecialType.System_ValueType ||
                (
                this.IsTrustedFrameworkMember(type) && SymbolEqualityComparer.Default.Equals(
                    type.OriginalDefinition,
                    this.context.Compilation.GetTypeByMetadataName("System.EventArgs")
                )
            )
        )

        // Issue #5964: a trusted framework method that the shared storage effect model covers, so its
        // declared parameter types bound which arguments it can run as delegates.
        private func FrameworkCalleeHasEffectContract(callee IMethodSymbol) bool {
            if !this.IsTrustedFrameworkMember(callee) {
                return false
            }
            let owner = callee.ContainingType
            let name = this.EffectTypeName(owner)
            return CoreStorageEffects.HasFrameworkMethodEffectModel(
                name,
                callee.Name,
                owner.IsUnmanagedType || owner.SpecialType == SpecialType.System_String
            ) &&
                !CoreStorageEffects.HasUnmodeledFrameworkCallbacks(name) &&
                !CoreStorageEffects.HasUnknownImportedMethodEffects(name, callee.Name)
        }

        private func ValueTypeIsDelegate(type ITypeSymbol?) bool {
            var current = type
            while current is IArrayTypeSymbol array {
                current = array.ElementType
            }
            return current?.TypeKind == TypeKind.Delegate ||
                current?.SpecialType == SpecialType.System_Delegate ||
                current?.SpecialType == SpecialType.System_MulticastDelegate
        }

        // Issue #5964: a value type that a delegate converts to: a delegate type, `object`, or an
        // interface that `System.Delegate` implements.
        private func ValueTypeMayHoldDelegate(type ITypeSymbol?) bool {
            var current = type
            while current is IArrayTypeSymbol array {
                current = array.ElementType
            }
            if this.ValueTypeIsDelegate(current) || current?.SpecialType == SpecialType.System_Object {
                return true
            }
            return current is INamedTypeSymbol{TypeKind: TypeKind.Interface} contract &&
                this
                .context
                .Compilation
                .GetSpecialType(SpecialType.System_Delegate)
                .AllInterfaces
                .Contains(contract.OriginalDefinition, SymbolEqualityComparer.Default)
        }

        // Issue #5964: a method called on a receiver runs the receiver's delegate targets only when it
        // belongs to a type that a delegate is: a delegate type's own members, and the members of
        // `System.Delegate` or its interfaces that the framework effect model does not cover
        // (`DynamicInvoke`, `BeginInvoke`). An `object` method does not run a delegate.
        private func ReceiverCallMayInvokeDelegate(callee IMethodSymbol) bool {
            let owner = callee.ContainingType
            if owner.TypeKind == TypeKind.Delegate {
                return true
            }
            let ownerIsDelegateContract = this.ValueTypeIsDelegate(owner) ||
                (owner.TypeKind == TypeKind.Interface && this.ValueTypeMayHoldDelegate(owner))
            return ownerIsDelegateContract && !this.FrameworkCalleeHasEffectContract(callee)
        }

        // Issue #5964: a declared parameter type that can hold a delegate. Generic code cannot invoke
        // a type-parameter or `object` value as a delegate.
        private func DeclaredTypeMayHoldDelegate(type ITypeSymbol) bool -> switch type {
            case array is IArrayTypeSymbol: this.DeclaredTypeMayHoldDelegate(array.ElementType)
            case named is INamedTypeSymbol: named.TypeKind == TypeKind.Delegate ||
                named.SpecialType == SpecialType.System_Delegate ||
                named.SpecialType == SpecialType.System_MulticastDelegate ||
                named.TypeArguments.Any((argument ITypeSymbol) -> this.DeclaredTypeMayHoldDelegate(argument))
            default: false
        }

        // Issue #5964: a static field whose every write this compilation's write index records:
        // readonly or private, declared here, and never passed by reference.
        private func DelegateFieldWritesAreIndexed(field IFieldSymbol) bool -> field.IsStatic &&
            (field.IsReadOnly || field.DeclaredAccessibility == Accessibility.Private) &&
            !field.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
            object.ReferenceEquals(this.context.SourceCompilation(field), this.context.Compilation) &&
            !this.GetEnvelopeCompilationIndex(nil).ByRefFieldWrites.Contains(field.OriginalDefinition)

        // Issue #5964: a new delegate that is only stored, not run: an argument that a trusted
        // framework callee cannot hold as a delegate, or the value of an indexed static field.
        // Each later run is a delegate invocation or a framework call through a delegate
        // parameter, and both check the stored targets.
        private func DelegateCreationIsOnlyStored(creation IOperation) bool {
            var node = creation.Parent
            while node is IDelegateCreationOperation || node is IConversionOperation{OperatorMethod: nil} {
                node = node?.Parent
            }
            switch node {
                case argument is IArgumentOperation {
                    let callee IMethodSymbol? = switch argument.Parent {
                        case invocation is IInvocationOperation: invocation.TargetMethod
                        case objectCreation is IObjectCreationOperation: objectCreation.Constructor
                        default: default(IMethodSymbol?)
                    }
                    return callee != nil && this.FrameworkCalleeHasEffectContract(callee) &&
                        argument.Parameter is {} parameter &&
                        !this.DeclaredTypeMayHoldDelegate(parameter.OriginalDefinition.Type)
                }
                case initializer is IFieldInitializerOperation {
                    return initializer.InitializedFields.Length == 1 && this.DelegateFieldWritesAreIndexed(
                        initializer.InitializedFields[0].OriginalDefinition
                    )
                }
                case assignment is ISimpleAssignmentOperation {
                    return assignment.Target is IFieldReferenceOperation target && this.DelegateFieldWritesAreIndexed(
                        target.Field.OriginalDefinition
                    )
                }
                default {
                    return false
                }
            }
        }

        // Issue #5964: the source callbacks that a delegate value can hold. A null holds none, and a
        // new delegate holds its target. A static field that only its own type or this compilation
        // can write holds the values of its initializer and its simple writes. Another value is unknown.
        private func DelegateTargetsMayExpose(
            value IOperation?,
            member ISymbol,
            setterBackedProperty IPropertySymbol?,
            visiting HashSet[ISymbol]
        ) bool {
            var cur = value
            while cur is IConversionOperation conv && conv.OperatorMethod == nil {
                cur = conv.Operand
            }
            // A value whose type cannot hold a delegate holds no callback.
            if cur?.Type is {} heldType && heldType is not ITypeParameterSymbol && !this.ValueTypeMayHoldDelegate(
                heldType
            ) {
                return false
            }
            if cur is IDelegateCreationOperation creation {
                cur = creation.Target
            }
            switch cur {
                case nil {
                    return false
                }
                case literal is ILiteralOperation {
                    return false
                }
                case defaultValue is IDefaultValueOperation {
                    return false
                }
                // An object creation is not a delegate; an array holds the delegates of its elements.
                case objectCreation is IObjectCreationOperation {
                    return false
                }
                case arrayCreation is IArrayCreationOperation {
                    return arrayCreation.Initializer != nil && this.ArrayInitializerLeaves(arrayCreation.Initializer!!)
                        .Any(
                        (element IOperation) -> this.DelegateTargetsMayExpose(
                            element,
                            member,
                            setterBackedProperty,
                            visiting
                        )
                    )
                }
                case lambda is IAnonymousFunctionOperation {
                    return this.MethodMayExposeMemberBeforeInit(lambda.Symbol, member, setterBackedProperty, visiting)
                }
                case flowLambda is IFlowAnonymousFunctionOperation {
                    return this.MethodMayExposeMemberBeforeInit(
                        flowLambda.Symbol,
                        member,
                        setterBackedProperty,
                        visiting
                    )
                }
                case methodRef is IMethodReferenceOperation {
                    return this.MethodMayExposeMemberBeforeInit(
                        methodRef.Method,
                        member,
                        setterBackedProperty,
                        visiting
                    )
                }
                case fieldRef is IFieldReferenceOperation {
                    let field = fieldRef.Field.OriginalDefinition
                    let index = this.GetEnvelopeCompilationIndex(nil)
                    if !this.DelegateFieldWritesAreIndexed(field) {
                        return true
                    }
                    if !visiting.Add(field) {
                        return false
                    }
                    for reference in field.DeclaringSyntaxReferences {
                        if reference.GetSyntax() is not VariableDeclaratorSyntax declarator {
                            return true
                        }
                        if declarator.Initializer is {} initializer {
                            using let initializerScope = this.context.UseSemanticModelFor(
                                declarator.SyntaxTree,
                                this.context.Compilation
                            )
                            if this.DelegateTargetsMayExpose(
                                GetEnvelopeExpressionOperation(initializer.Value, this.context.SemanticModel),
                                member,
                                setterBackedProperty,
                                visiting
                            ) {
                                return true
                            }
                        }
                    }
                    if index.Writes.TryGetValue(field, out var writes) {
                        for write in writes {
                            using let writeScope = this.context.UseSemanticModelFor(
                                write.Tree,
                                this.context.Compilation
                            )
                            let written = (
                                this.context.SemanticModel.GetOperation(write.Assignment) as ISimpleAssignmentOperation
                            )?.Value
                            if written == nil || this.DelegateTargetsMayExpose(
                                written,
                                member,
                                setterBackedProperty,
                                visiting
                            ) {
                                return true
                            }
                        }
                    }
                    return false
                }
                default {
                    return true
                }
            }
        }

        // Issue #5964: the static type whose runtime types a value can have: the element type of an
        // array, and the class constraint of a type parameter or `object`.
        private func CallbackStaticType(type ITypeSymbol?) ITypeSymbol? {
            var staticType = type
            while staticType is IArrayTypeSymbol arrayType {
                staticType = arrayType.ElementType
            }
            if staticType is ITypeParameterSymbol typeParameter {
                staticType = typeParameter.ConstraintTypes.FirstOrDefault(
                    (t ITypeSymbol) -> t.TypeKind == TypeKind.Class
                ) ??
                    cast[ITypeSymbol?](this.context.Compilation.GetSpecialType(SpecialType.System_Object))
            }
            return staticType
        }

        // Issue #5964: the source callbacks that metadata code can reach through a value of a static
        // type. The runtime type is the static type or a source type that derives from it; only a
        // literal or a creation proves the static type exactly. A delegate runs no source override.
        private func StaticTypeCallbacksMayExpose(
            staticType ITypeSymbol?,
            createdExactly bool,
            frameworkCaller bool,
            member ISymbol,
            setterBackedProperty IPropertySymbol?,
            visiting HashSet[ISymbol]
        ) bool {
            if this.ValueTypeIsDelegate(staticType) ||
                staticType is not INamedTypeSymbol valueType ||
                valueType.IsValueType &&
                valueType.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                return false
            }
            let staticTypeIsSource = !valueType.DeclaringSyntaxReferences.IsDefaultOrEmpty
            if !staticTypeIsSource && (createdExactly || valueType.IsSealed) {
                return false
            }
            let runtimeTypes = List[INamedTypeSymbol]()
            if staticTypeIsSource {
                runtimeTypes.Add(valueType.OriginalDefinition)
            }
            if !createdExactly &&
                this
                .GetEnvelopeCompilationIndex(nil)
                .DerivedSourceTypes
                .TryGetValue(valueType.OriginalDefinition, out var derivedRuntimeTypes) {
                runtimeTypes.AddRange(derivedRuntimeTypes)
            }
            return this.RuntimeTypeCallbacksMayExpose(
                runtimeTypes,
                frameworkCaller,
                member,
                setterBackedProperty,
                visiting
            )
        }

        // Issue #5964: a synthesized record member (printing, equality, hashing, deconstruction, or
        // cloning) reads the instance fields and property getters of the record and its base records.
        // Framework code then runs the `ToString`, `Equals`, and `GetHashCode` of the field values.
        private func SynthesizedRecordMemberMayExpose(
            record INamedTypeSymbol,
            member ISymbol,
            setterBackedProperty IPropertySymbol?,
            visiting HashSet[ISymbol]
        ) bool {
            var owner INamedTypeSymbol? = record
            while owner != nil && owner.IsRecord && !owner.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                for recordMember in owner.GetMembers() {
                    if recordMember.IsStatic {
                        continue
                    }
                    if recordMember is IPropertySymbol{GetMethod: {} getter} &&
                        !getter.IsImplicitlyDeclared &&
                        this.MethodMayExposeMemberBeforeInit(getter, member, setterBackedProperty, visiting) {
                        return true
                    }
                    if recordMember is IFieldSymbol field && this.StaticTypeCallbacksMayExpose(
                        this.CallbackStaticType(field.Type),
                        false,
                        true,
                        member,
                        setterBackedProperty,
                        visiting
                    ) {
                        return true
                    }
                }
                owner = owner.BaseType
            }
            return owner != nil && owner.IsRecord && owner.DeclaringSyntaxReferences.IsDefaultOrEmpty
        }

        // Issue #5964: metadata code reaches source code of a value only through the overrides and
        // interface implementations of its runtime types. Trusted framework code names only
        // framework slots.
        private func RuntimeTypeCallbacksMayExpose(
            runtimeTypes List[INamedTypeSymbol],
            frameworkCaller bool,
            member ISymbol,
            setterBackedProperty IPropertySymbol?,
            visiting HashSet[ISymbol]
        ) bool {
            let CallerNames = (slot IMethodSymbol) -> !frameworkCaller || this.IsTrustedFrameworkMember(slot)
            let RootSlot = (overrider IMethodSymbol) -> {
                var root = overrider
                while root.OverriddenMethod is {} next {
                    root = next
                }
                return root
            }
            for runtimeType in runtimeTypes {
                var owner INamedTypeSymbol? = runtimeType
                while owner != nil && !owner.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                    for overrider in owner.GetMembers().OfType[IMethodSymbol]() {
                        if !overrider.IsStatic &&
                            (
                            (overrider.IsOverride && CallerNames(RootSlot(overrider))) ||
                                overrider.ExplicitInterfaceImplementations.Any(CallerNames)
                        ) &&
                            this.MethodMayExposeMemberBeforeInit(
                            overrider,
                            member,
                            setterBackedProperty,
                            visiting,
                            exactDispatch: true
                        ) {
                            return true
                        }
                    }
                    owner = owner.BaseType
                }
                for contract in runtimeType.AllInterfaces {
                    for slot in contract.GetMembers().OfType[IMethodSymbol]() {
                        if CallerNames(slot) && runtimeType.FindImplementationForInterfaceMember(
                            slot
                        ) is IMethodSymbol implementation &&
                            !implementation.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
                            this.MethodMayExposeMemberBeforeInit(
                            implementation,
                            member,
                            setterBackedProperty,
                            visiting,
                            exactDispatch: true
                        ) {
                            return true
                        }
                    }
                }
            }
            return false
        }

        // Issue #5964: reports whether a reaching call can read the member or publish `this`.
        // C# binds a virtual call to the least-overridden member, so dispatch stays conservative.
        // The visited set is a reachability set: one exposing callee makes each caller expose.
        private func MethodMayExposeMemberBeforeInit(
            method IMethodSymbol,
            member ISymbol,
            setterBackedProperty IPropertySymbol?,
            visiting HashSet[ISymbol],
            exactDispatch bool = false
        ) bool {
            if method.MethodKind == MethodKind.Constructor && this.IsCallbackFreeBaseConstructorOwner(
                method.ContainingType
            ) {
                return false
            }
            // A caller that enumerates every runtime source type passes `exactDispatch`.
            if !exactDispatch && HasOpenDispatch(method) {
                return true
            }
            let canonical = (method.PartialImplementationPart ?? method).OriginalDefinition
            // A constructor body runs after its initializer. Only a direct object or
            // value-type base call has no observable effect on this instance.
            let hasOpaqueBaseCall = canonical.MethodKind == MethodKind.Constructor &&
                !this.IsCallbackFreeBaseConstructorOwner(canonical.ContainingType.BaseType)
            // Instance field initializers run before a constructor body. They cannot name `this`,
            // so they can reach only a static member.
            let InstanceInitializersMayExpose = () -> {
                if !member.IsStatic {
                    return false
                }
                for typeMember in canonical.ContainingType.GetMembers() {
                    if !typeMember.IsStatic && this.MemberInitializerMayExposeMember(
                        typeMember,
                        member,
                        setterBackedProperty,
                        visiting
                    ) {
                        return true
                    }
                }
                return false
            }
            if canonical.MethodKind == MethodKind.Constructor && canonical.IsImplicitlyDeclared {
                return hasOpaqueBaseCall || (visiting.Add(canonical) && InstanceInitializersMayExpose())
            }
            if canonical.IsAbstract ||
                canonical.IsExtern ||
                canonical.MethodKind == MethodKind.DelegateInvoke ||
                canonical.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                return true
            }
            if !visiting.Add(canonical) {
                return false
            }
            if canonical.IsImplicitlyDeclared && canonical.ContainingType.IsRecord {
                return this.SynthesizedRecordMemberMayExpose(
                    canonical.ContainingType,
                    member,
                    setterBackedProperty,
                    visiting
                )
            }
            for declRef in canonical.DeclaringSyntaxReferences {
                let syntax = declRef.GetSyntax()
                var body SyntaxNode? = nil
                switch syntax {
                    case accessor is AccessorDeclarationSyntax {
                        if accessor.Body == nil && accessor.ExpressionBody == nil {
                            continue
                        }
                        body = cast[SyntaxNode?](accessor.Body) ?? accessor.ExpressionBody
                    }
                    // A primary constructor runs only its base call and the instance initializers.
                    case primaryOwner is TypeDeclarationSyntax when canonical.MethodKind == MethodKind.Constructor {
                        if hasOpaqueBaseCall || InstanceInitializersMayExpose() {
                            return true
                        }
                        continue
                    }
                    case ctorDecl is ConstructorDeclarationSyntax {
                        if hasOpaqueBaseCall || ctorDecl.Initializer?.IsKind(
                            SyntaxKind.ThisConstructorInitializer
                        ) == true ||
                            InstanceInitializersMayExpose() {
                            return true
                        }
                        body = cast[SyntaxNode?](ctorDecl.Body) ?? ctorDecl.ExpressionBody
                    }
                    case methodDecl is BaseMethodDeclarationSyntax {
                        body = cast[SyntaxNode?](methodDecl.Body) ?? methodDecl.ExpressionBody
                    }
                    case propDecl is PropertyDeclarationSyntax {
                        body = propDecl.ExpressionBody
                    }
                    case arrow is ArrowExpressionClauseSyntax {
                        body = arrow
                    }
                    case localFunc is LocalFunctionStatementSyntax {
                        body = cast[SyntaxNode?](localFunc.Body) ?? localFunc.ExpressionBody
                    }
                    case lambda is AnonymousFunctionExpressionSyntax {
                        body = lambda.Body
                    }
                    default {
                        return true
                    }
                }
                if body == nil {
                    return true
                }
                using let modelScope = this.context.UseSemanticModelForSymbol(body.SyntaxTree, canonical)
                if modelScope == nil {
                    return true
                }
                let bodyOp = this.context.SemanticModel.GetOperation(body)
                if bodyOp == nil {
                    return true
                }
                this.OperationTransfersMemberState(
                    bodyOp,
                    false,
                    member,
                    setterBackedProperty,
                    nil,
                    visiting,
                    true,
                    nil,
                    nil,
                    out var exposed
                )
                if exposed {
                    return true
                }
            }
            return false
        }

        // Issue #5964: walks one operation in C# evaluation order and returns the member state.
        // A store changes the state after its target operands, its value, and an own setter run.
        // A read, a reaching call, or a `this` escape exposes the member only on a weak state.
        // A null `store` keeps the state, because a callee body is a tree and not a graph.
        // One exposing query ends the walk, so the visited set stays a reachability set.
        private func OperationTransfersMemberState(
            rootOp IOperation,
            start bool,
            member ISymbol,
            setterBackedProperty IPropertySymbol?,
            captureIsOwnMember HashSet[CaptureId]?,
            visiting HashSet[ISymbol],
            checkExposure bool,
            store Func[IOperation, bool, bool]?,
            callSummary Func[IMethodSymbol, int32]?,
            out exposed bool
        ) bool {
            var assigned = start
            var exposes = false
            let Weak = () -> checkExposure && !assigned
            let IsContainingTypeInstance = (inst IOperation?) -> {
                var cur = inst
                while cur is IConversionOperation conv && conv.OperatorMethod == nil && !conv.IsTryCast {
                    cur = conv.Operand
                }
                return cur is IInstanceReferenceOperation{ReferenceKind: InstanceReferenceKind.ContainingTypeInstance}
            }
            let MatchesOwnMember = (target IOperation?) -> {
                if target == nil {
                    return false
                }
                var cur = target
                while cur is IConversionOperation conv && conv.OperatorMethod == nil && !conv.IsTryCast {
                    cur = conv.Operand
                }
                if cur is IFlowCaptureReferenceOperation capRef &&
                    captureIsOwnMember != nil &&
                    captureIsOwnMember.Contains(capRef.Id) {
                    return true
                }
                return this.DeconstructionElementMatchesSymbol(cur, member, ownReceiverOnly: true) ||
                    (
                    setterBackedProperty != nil && this.DeconstructionElementMatchesSymbol(
                        cur,
                        setterBackedProperty,
                        ownReceiverOnly: true
                    )
                )
            }
            // A null test of the member does not read it. Only that member read is exempt: the
            // other operand still runs in evaluation order. An overloaded equality operator is a
            // call, not a null test.
            let NullTestOf = (op IOperation) -> {
                switch op {
                    case isNull is IIsNullOperation {
                        return (MatchesOwnMember(isNull.Operand), default(IOperation?))
                    }
                    case bin is IBinaryOperation when
                    (
                        bin.OperatorKind == BinaryOperatorKind.Equals ||
                            bin.OperatorKind == BinaryOperatorKind.NotEquals
                    ) &&
                        bin.OperatorMethod == nil {
                        if MatchesOwnMember(bin.LeftOperand) && IsDefinitelyNullOperation(bin.RightOperand) {
                            return (true, cast[IOperation?](bin.RightOperand))
                        }
                        if MatchesOwnMember(bin.RightOperand) && IsDefinitelyNullOperation(bin.LeftOperand) {
                            return (true, cast[IOperation?](bin.LeftOperand))
                        }
                        return (false, default(IOperation?))
                    }
                    default {
                        return (false, default(IOperation?))
                    }
                }
            }
            // One reachability rule decides each used method, accessor, constructor, or field.
            // An instance member is reachable through own-instance calls only. A static member is
            // reachable from any source code and from the initializer of another source type.
            // Metadata code cannot name a source member.
            let UseMayExpose = (used ISymbol?, instance IOperation?) -> {
                if used == nil {
                    return false
                }
                // A local function or lambda has no receiver, but it can capture `this`.
                if !member.IsStatic {
                    return used is IMethodSymbol ownMethod &&
                        (
                        IsContainingTypeInstance(instance) ||
                            ownMethod.MethodKind is MethodKind.LocalFunction or
                            MethodKind.AnonymousFunction
                    ) &&
                        this.MethodMayExposeMemberBeforeInit(ownMethod, member, setterBackedProperty, visiting)
                }
                // A constant does not run the initializer of its declaring type.
                if (used.IsStatic || used is IMethodSymbol{MethodKind: MethodKind.Constructor}) &&
                    used is not IFieldSymbol{IsConst: true} &&
                    used.ContainingType is {} usedType &&
                    this.TypeInitializerMayExposeMember(usedType, member, setterBackedProperty, visiting) {
                    return true
                }
                // A delegate can hold any source callback, so its invocation stays conservative.
                return used is IMethodSymbol sourceMethod &&
                    (
                    sourceMethod.MethodKind == MethodKind.DelegateInvoke ||
                        (
                        sourceMethod.ContainingType is {} sourceType &&
                            !sourceType.DeclaringSyntaxReferences.IsDefaultOrEmpty
                    )
                ) &&
                    this.MethodMayExposeMemberBeforeInit(sourceMethod, member, setterBackedProperty, visiting)
            }
            // Metadata code can call back into the overrides and interface implementations of a
            // source value, or of the elements of a source array. The runtime type is the static
            // type or any source type that derives from it or implements it; an `object` or
            // type-parameter value can be any source type. Only a literal or a creation proves a
            // runtime type. Only a static member is reachable that way; another instance cannot
            // reach `this`. `mayInvokeDelegate` says whether the callee can run the value as a
            // delegate: through a delegate-capable parameter of a modeled framework callee, any
            // parameter of another callee, or a receiver method that can invoke its delegate.
            let ValueCallbacksMayExpose = (value IOperation?, frameworkCaller bool, mayInvokeDelegate bool) -> {
                // A conversion to a delegate type keeps the value a delegate, even when its operand is
                // stored as `object`.
                var cur = value
                var delegateView = false
                while cur is IConversionOperation conv && conv.OperatorMethod == nil {
                    if this.ValueTypeIsDelegate(conv.Type) {
                        delegateView = true
                    }
                    cur = conv.Operand
                }
                let staticType = this.CallbackStaticType(cur?.Type)
                // A value whose type can hold a delegate runs its stored targets where the callee
                // can invoke it.
                if (delegateView || this.ValueTypeMayHoldDelegate(staticType)) &&
                    mayInvokeDelegate &&
                    this.DelegateTargetsMayExpose(cur, member, setterBackedProperty, visiting) {
                    return true
                }
                if delegateView {
                    return false
                }
                return this.StaticTypeCallbacksMayExpose(
                    staticType,
                    cur is ILiteralOperation or IObjectCreationOperation,
                    frameworkCaller,
                    member,
                    setterBackedProperty,
                    visiting
                )
            }
            // A setter also receives the assigned value, which is not an argument operation.
            let MetadataCallbacksMayExpose = (
                callee IMethodSymbol?,
                instance IOperation?,
                arguments ImmutableArray[IArgumentOperation],
                assignedValue IOperation?
            ) -> {
                if !member.IsStatic || callee == nil || !callee.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                    return false
                }
                // Identity comparison runs no member of its arguments.
                if this.IsTrustedFrameworkMember(callee) &&
                    callee.ContainingType.SpecialType == SpecialType.System_Object &&
                    callee.Name == "ReferenceEquals" {
                    return false
                }
                let frameworkCaller = this.IsTrustedFrameworkMember(callee)
                let modeledCaller = this.FrameworkCalleeHasEffectContract(callee)
                if ValueCallbacksMayExpose(instance, frameworkCaller, this.ReceiverCallMayInvokeDelegate(callee)) {
                    return true
                }
                for argument in arguments {
                    let declared = if modeledCaller {
                        argument.Parameter?.OriginalDefinition.Type
                    } else {
                        default(ITypeSymbol?)
                    }
                    if argument.Value is IArrayCreationOperation{Initializer: {} paramsElements} {
                        for element in this.ArrayInitializerLeaves(paramsElements) {
                            if ValueCallbacksMayExpose(
                                element,
                                frameworkCaller,
                                !(declared is IArrayTypeSymbol paramsType) || this.DeclaredTypeMayHoldDelegate(
                                    paramsType.ElementType
                                )
                            ) {
                                return true
                            }
                        }
                    } else if ValueCallbacksMayExpose(
                        argument.Value,
                        frameworkCaller,
                        declared == nil || this.DeclaredTypeMayHoldDelegate(declared)
                    ) {
                        return true
                    }
                }
                if assignedValue != nil {
                    let declaredValue = if modeledCaller {
                        callee.Parameters.LastOrDefault()?.OriginalDefinition.Type
                    } else {
                        default(ITypeSymbol?)
                    }
                    return ValueCallbacksMayExpose(
                        assignedValue,
                        frameworkCaller,
                        declaredValue == nil || this.DeclaredTypeMayHoldDelegate(declaredValue)
                    )
                }
                return false
            }
            let ResourcesMayExpose = (resources IOperation) -> {
                if resources is not IVariableDeclarationGroupOperation {
                    return ValueCallbacksMayExpose(resources, false, false)
                }
                for declarator in resources.Descendants().OfType[IVariableDeclaratorOperation]() {
                    if ValueCallbacksMayExpose(declarator.Initializer?.Value, false, false) {
                        return true
                    }
                }
                return false
            }
            // A property write runs its setter, even when the property is the member. A missing
            // setter means a getter-only auto-property write to its backing field.
            // An own accessor in a constructor graph uses its graph summary, so a setter that stores
            // and then reads is not an exposure.
            // `value` is the assigned value; a compound, increment, or deconstruction write passes the
            // write itself, whose type is the stored value's static type.
            let SetterMayExpose = (
                target IOperation?,
                value IOperation?
            ) -> target is IPropertyReferenceOperation writtenProp &&
                (
                if callSummary != nil &&
                    !member.IsStatic &&
                    IsContainingTypeInstance(writtenProp.Instance) &&
                    writtenProp.Property.SetMethod is {} ownSetter {
                    callSummary(ownSetter) < 0
                } else {
                    UseMayExpose(writtenProp.Property.SetMethod, writtenProp.Instance) ||
                        MetadataCallbacksMayExpose(
                        writtenProp.Property.SetMethod,
                        writtenProp.Instance,
                        writtenProp.Arguments,
                        value
                    )
                }
            )
            // A write stores the member directly, or through an own setter whose graph summary assigns
            // it; the store still checks the actual value.
            let StoresMember = (target IOperation?) -> MatchesOwnMember(target) ||
                (
                callSummary != nil &&
                    !member.IsStatic &&
                    target is IPropertyReferenceOperation ownWrite &&
                    IsContainingTypeInstance(ownWrite.Instance) &&
                    ownWrite.Property.SetMethod is {} assigningSetter &&
                    callSummary(assigningSetter) > 0
            )
            // Phase 0 visits an operation, phase 1 completes it after its operands, and
            // phase 2 starts the conditional value of a `??=` write.
            let stack = Stack[(Op IOperation, Phase int32, Saved bool)]()
            let Visit = (op IOperation) -> stack.Push((op, 0, false))
            let VisitChildren = (op IOperation, skip IOperation?) -> {
                let children = op.ChildOperations.ToList()
                for var c = children.Count - 1; c >= 0; c-- {
                    if !object.ReferenceEquals(children[c], skip) {
                        Visit(children[c])
                    }
                }
            }
            // The receiver and arguments of a member access run before the access itself.
            // An own-instance receiver is not an escape.
            let VisitAccessOperands = (instance IOperation?, arguments ImmutableArray[IArgumentOperation]) -> {
                for var a = arguments.Length - 1; a >= 0; a-- {
                    Visit(arguments[a])
                }
                if instance != nil && !IsContainingTypeInstance(instance) {
                    Visit(instance)
                }
            }
            // Target operands run before the value. A member target has none.
            let VisitTargetOperands = (target IOperation?) -> {
                if target == nil || MatchesOwnMember(target) {
                    return
                }
                switch target {
                    case writtenProp is IPropertyReferenceOperation {
                        VisitAccessOperands(writtenProp.Instance, writtenProp.Arguments)
                    }
                    case writtenField is IFieldReferenceOperation {
                        VisitAccessOperands(writtenField.Instance, ImmutableArray[IArgumentOperation].Empty)
                    }
                    default {
                        Visit(target)
                    }
                }
            }
            let DeconstructionTargets = (target IOperation) -> {
                let result = List[IOperation]()
                let pending = Stack[IOperation]()
                pending.Push(target)
                while pending.Count != 0 {
                    var cur = pending.Pop()
                    while cur is IConversionOperation conv && conv.OperatorMethod == nil {
                        cur = conv.Operand
                    }
                    if cur is ITupleOperation tuple {
                        for var e = tuple.Elements.Length - 1; e >= 0; e-- {
                            pending.Push(tuple.Elements[e])
                        }
                    } else if cur is not IDeclarationExpressionOperation {
                        result.Add(cur)
                    }
                }
                return result
            }
            Visit(rootOp)
            while stack.Count != 0 && !exposes {
                let (cur, phase, saved) = stack.Pop()
                if phase == 1 {
                    switch cur {
                        case simple is ISimpleAssignmentOperation {
                            if Weak() && SetterMayExpose(simple.Target, simple.Value) {
                                exposes = true
                            } else if store != nil && StoresMember(simple.Target) {
                                assigned = store(simple, assigned)
                            }
                        }
                        case coal is ICoalesceAssignmentOperation {
                            // The value and the setter run only on the null path, so both paths join.
                            if Weak() && SetterMayExpose(coal.Target, coal.Value) {
                                exposes = true
                            }
                            let joined = saved && assigned
                            assigned = if store != nil && StoresMember(coal.Target) {
                                store(coal, joined)
                            } else {
                                joined
                            }
                        }
                        case deconstruct is IDeconstructionAssignmentOperation {
                            // C# writes the targets left to right, so each setter sees the earlier stores.
                            var stored = false
                            for target in DeconstructionTargets(deconstruct.Target) {
                                if Weak() && SetterMayExpose(target, target) {
                                    exposes = true
                                    break
                                }
                                if !stored && store != nil && MatchesOwnMember(target) {
                                    assigned = store(deconstruct, assigned)
                                    stored = true
                                }
                            }
                            if !stored && store != nil {
                                assigned = store(deconstruct, assigned)
                            }
                        }
                        case arg is IArgumentOperation when arg.Parameter?.RefKind is RefKind.Ref or RefKind.Out {
                            if store != nil {
                                assigned = store(arg, assigned)
                            }
                        }
                        case propRef is IPropertyReferenceOperation {
                            // A metadata accessor can call back into its receiver or index arguments.
                            exposes = Weak() &&
                                (
                                UseMayExpose(propRef.Property.GetMethod, propRef.Instance) ||
                                    MetadataCallbacksMayExpose(
                                    propRef.Property.GetMethod,
                                    propRef.Instance,
                                    propRef.Arguments,
                                    nil
                                )
                            )
                        }
                        // A compound or increment write reads its target, runs its operator, and then writes.
                        case compound is ICompoundAssignmentOperation {
                            exposes = Weak() &&
                                (
                                UseMayExpose(compound.OperatorMethod, nil) || SetterMayExpose(compound.Target, compound)
                            )
                        }
                        case increment is IIncrementOrDecrementOperation {
                            exposes = Weak() &&
                                (
                                UseMayExpose(increment.OperatorMethod, nil) ||
                                    SetterMayExpose(increment.Target, increment)
                            )
                        }
                        case methodRef is IMethodReferenceOperation {
                            exposes = Weak() &&
                                (
                                IsContainingTypeInstance(methodRef.Instance) ||
                                    (
                                    !(member.IsStatic && this.DelegateCreationIsOnlyStored(methodRef)) &&
                                        UseMayExpose(methodRef.Method, methodRef.Instance)
                                )
                            )
                        }
                        case inv is IInvocationOperation {
                            if callSummary != nil &&
                                inv.TargetMethod.MethodKind == MethodKind.Constructor &&
                                IsContainingTypeInstance(inv.Instance) {
                                let chained = callSummary(inv.TargetMethod)
                                if chained > 0 {
                                    assigned = true
                                } else if chained < 0 {
                                    exposes = Weak()
                                }
                            } else {
                                exposes = Weak() &&
                                    (
                                    UseMayExpose(inv.TargetMethod, inv.Instance) ||
                                        MetadataCallbacksMayExpose(inv.TargetMethod, inv.Instance, inv.Arguments, nil)
                                )
                            }
                        }
                        case creation is IObjectCreationOperation {
                            exposes = Weak() &&
                                (
                                UseMayExpose(creation.Constructor, nil) ||
                                    MetadataCallbacksMayExpose(creation.Constructor, nil, creation.Arguments, nil)
                            )
                        }
                        // A callee body keeps `using`; disposal can call back into the resource type.
                        case usingOp is IUsingOperation {
                            exposes = Weak() && member.IsStatic && ResourcesMayExpose(usingOp.Resources)
                        }
                        case usingDeclaration is IUsingDeclarationOperation {
                            exposes = Weak() && member.IsStatic && ResourcesMayExpose(usingDeclaration.DeclarationGroup)
                        }
                        case eventAssign is IEventAssignmentOperation {
                            let eventRef = eventAssign.EventReference as IEventReferenceOperation
                            exposes = Weak() &&
                                eventRef != nil &&
                                (
                                IsContainingTypeInstance(eventRef.Instance) ||
                                    UseMayExpose(
                                    if eventAssign.Adds {
                                        eventRef.Event.AddMethod
                                    } else {
                                        eventRef.Event.RemoveMethod
                                    },
                                    eventRef.Instance
                                )
                            )
                        }
                        // A control-flow graph lowers foreach to these calls; a callee body keeps the loop.
                        case loop is IForEachLoopOperation {
                            if Weak() &&
                                loop.Syntax is CommonForEachStatementSyntax loopSyntax &&
                                loop.SemanticModel != nil {
                                let info = loop.SemanticModel.GetForEachStatementInfo(loopSyntax)
                                exposes = UseMayExpose(info.GetEnumeratorMethod, loop.Collection) ||
                                    UseMayExpose(info.MoveNextMethod, nil) ||
                                    UseMayExpose(info.CurrentProperty?.GetMethod, nil) ||
                                    UseMayExpose(info.DisposeMethod, nil)
                            }
                        }
                        default {
                            exposes = Weak() && UseMayExpose(this.OperationCallbackMethod(cur), nil)
                        }
                    }
                    continue
                }
                if phase == 2 {
                    let coal = cast[ICoalesceAssignmentOperation](cur)
                    // A `??=` write reads its target first. A read of the member itself is the null test.
                    if Weak() &&
                        coal.Target is IPropertyReferenceOperation readProp &&
                        !MatchesOwnMember(readProp) &&
                        UseMayExpose(readProp.Property.GetMethod, readProp.Instance) {
                        exposes = true
                        continue
                    }
                    stack.Push((cur, 1, assigned))
                    Visit(coal.Value)
                    continue
                }
                // A delegate or local function can run before initialization, so its body is a
                // reaching callee. A control-flow graph keeps a lambda as a flow operation.
                let delegateBody IMethodSymbol? = switch cur {
                    case lambda is IAnonymousFunctionOperation: lambda.Symbol
                    case flowLambda is IFlowAnonymousFunctionOperation: flowLambda.Symbol
                    case localFunction is ILocalFunctionOperation: localFunction.Symbol
                    default: default(IMethodSymbol?)
                }
                if delegateBody != nil {
                    exposes = Weak() &&
                        !(member.IsStatic && this.DelegateCreationIsOnlyStored(cur)) &&
                        this.MethodMayExposeMemberBeforeInit(delegateBody, member, setterBackedProperty, visiting)
                    continue
                }
                let (isNullTest, nullSide) = NullTestOf(cur)
                if isNullTest {
                    if nullSide != nil {
                        Visit(nullSide)
                    }
                    continue
                }
                switch cur {
                    case cap is IFlowCaptureOperation when MatchesOwnMember(cap.Value) {
                        if captureIsOwnMember != nil {
                            captureIsOwnMember.Add(cap.Id)
                        }
                    }
                    case capRef is IFlowCaptureReferenceOperation when
                    captureIsOwnMember != nil && captureIsOwnMember.Contains(capRef.Id) {
                        exposes = Weak()
                    }
                    case simple is ISimpleAssignmentOperation {
                        stack.Push((cur, 1, false))
                        Visit(simple.Value)
                        VisitTargetOperands(simple.Target)
                    }
                    case coal is ICoalesceAssignmentOperation {
                        stack.Push((cur, 2, false))
                        VisitTargetOperands(coal.Target)
                    }
                    case deconstruct is IDeconstructionAssignmentOperation {
                        // Target receivers and indices run first, then the value, then the writes.
                        stack.Push((cur, 1, false))
                        Visit(deconstruct.Value)
                        let targets = DeconstructionTargets(deconstruct.Target)
                        for var t = targets.Count - 1; t >= 0; t-- {
                            VisitTargetOperands(targets[t])
                        }
                    }
                    case arg is IArgumentOperation when
                    (arg.Parameter?.RefKind == RefKind.Ref || arg.Parameter?.RefKind == RefKind.Out) &&
                        MatchesOwnMember(arg.Value) {
                        stack.Push((cur, 1, false))
                        Visit(arg.Value)
                    }
                    case fieldRef is IFieldReferenceOperation {
                        if MatchesOwnMember(fieldRef) {
                            exposes = Weak()
                        } else if Weak() && UseMayExpose(fieldRef.Field, fieldRef.Instance) {
                            exposes = true
                        } else {
                            VisitAccessOperands(fieldRef.Instance, ImmutableArray[IArgumentOperation].Empty)
                        }
                    }
                    case propRef is IPropertyReferenceOperation {
                        if MatchesOwnMember(propRef) {
                            exposes = Weak()
                        } else {
                            stack.Push((cur, 1, false))
                            VisitAccessOperands(propRef.Instance, propRef.Arguments)
                        }
                    }
                    case inv is IInvocationOperation {
                        stack.Push((cur, 1, false))
                        VisitChildren(
                            cur,
                            if IsContainingTypeInstance(inv.Instance) {
                                inv.Instance
                            } else {
                                nil
                            }
                        )
                    }
                    case creation is IObjectCreationOperation {
                        stack.Push((cur, 1, false))
                        VisitChildren(cur, nil)
                    }
                    case methodRef is IMethodReferenceOperation {
                        stack.Push((cur, 1, false))
                        if methodRef.Instance is {} receiver && !IsContainingTypeInstance(receiver) {
                            Visit(receiver)
                        }
                    }
                    case compound is ICompoundAssignmentOperation {
                        stack.Push((cur, 1, false))
                        Visit(compound.Value)
                        Visit(compound.Target)
                    }
                    case increment is IIncrementOrDecrementOperation {
                        stack.Push((cur, 1, false))
                        Visit(increment.Target)
                    }
                    case eventAssign is IEventAssignmentOperation {
                        stack.Push((cur, 1, false))
                        Visit(eventAssign.HandlerValue)
                        if eventAssign.EventReference is IEventReferenceOperation{Instance: {} eventReceiver} &&
                            !IsContainingTypeInstance(eventReceiver) {
                            Visit(eventReceiver)
                        }
                    }
                    case eventRef is IEventReferenceOperation {
                        exposes = Weak() && IsContainingTypeInstance(eventRef.Instance)
                    }
                    case loop is IForEachLoopOperation {
                        stack.Push((cur, 1, false))
                        VisitChildren(cur, nil)
                    }
                    case usingOp is IUsingOperation {
                        stack.Push((cur, 1, false))
                        VisitChildren(cur, nil)
                    }
                    case usingDeclaration is IUsingDeclarationOperation {
                        stack.Push((cur, 1, false))
                        VisitChildren(cur, nil)
                    }
                    case instRef is IInstanceReferenceOperation when
                    instRef.ReferenceKind == InstanceReferenceKind.ContainingTypeInstance {
                        exposes = Weak()
                    }
                    default {
                        // A user-defined operator or conversion runs after its operands.
                        if cur is not IArgumentOperation && this.OperationCallbackMethod(cur) != nil {
                            stack.Push((cur, 1, false))
                        }
                        VisitChildren(cur, nil)
                    }
                }
            }
            exposed = exposes
            return assigned
        }

        // Issue #5964: one graph summary for a constructor or accessor that runs on the instance under
        // analysis. It is 1 when the graph assigns the member without an earlier read, 0 when it has
        // no earlier read, and -1 when it can expose the member. An accessor assumes a non-null
        // `value`; the caller's store checks the actual value. A trusted framework constructor
        // reaches source code only through framework slots of the instance under construction:
        // the member's type or a source type that derives from it. Another non-source callee is -1.
        private func MemberCallSummary(
            callee IMethodSymbol,
            member ISymbol,
            setterBackedProperty IPropertySymbol?,
            state EnvelopeQueryState
        ) int32 {
            let canonical = callee.OriginalDefinition
            if canonical.MethodKind == MethodKind.Constructor && this.IsCallbackFreeBaseConstructorOwner(
                canonical.ContainingType
            ) {
                return 0
            }
            if canonical.ContainingType.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                if canonical.MethodKind != MethodKind.Constructor || !this.IsTrustedFrameworkMember(canonical) ||
                    member.ContainingType is not{} constructedType {
                    return -1
                }
                let runtimeTypes = List[INamedTypeSymbol]{constructedType.OriginalDefinition}
                if this
                    .GetEnvelopeCompilationIndex(nil)
                    .DerivedSourceTypes
                    .TryGetValue(constructedType.OriginalDefinition, out var derivedRuntimeTypes) {
                    runtimeTypes.AddRange(derivedRuntimeTypes)
                }
                return if this.RuntimeTypeCallbacksMayExpose(
                    runtimeTypes,
                    true,
                    member,
                    setterBackedProperty,
                    HashSet[ISymbol](SymbolEqualityComparer.Default)
                ) {
                    -1
                } else {
                    0
                }
            }
            if canonical.MethodKind == MethodKind.Constructor {
                if this.ConstructorDefinitelyAssignsMember(
                    canonical,
                    member,
                    state,
                    HashSet[IMethodSymbol](SymbolEqualityComparer.Default),
                    setterBackedProperty
                ) {
                    return 1
                }
                return if this.ConstructorDefinitelyAssignsMember(
                    canonical,
                    member,
                    state,
                    HashSet[IMethodSymbol](SymbolEqualityComparer.Default),
                    setterBackedProperty,
                    requireExit: false
                ) {
                    0
                } else {
                    -1
                }
            }
            if HasOpenDispatch(canonical) || canonical.AssociatedSymbol is not IPropertySymbol accessedProperty {
                return -1
            }
            // An accessor graph that reaches its own summary again stays conservative.
            if !state.ActiveCallSummaries.Add(canonical) {
                return -1
            }
            try {
                return this.AccessorCallSummary(canonical, accessedProperty, member, setterBackedProperty, state)
            } finally {
                state.ActiveCallSummaries.Remove(canonical)
            }
        }

        private func AccessorCallSummary(
            canonical IMethodSymbol,
            accessedProperty IPropertySymbol,
            member ISymbol,
            setterBackedProperty IPropertySymbol?,
            state EnvelopeQueryState
        ) int32 {
            for reference in canonical.DeclaringSyntaxReferences {
                if reference.GetSyntax() is not AccessorDeclarationSyntax accessorDecl {
                    return -1
                }
                if accessorDecl.Body == nil && accessorDecl.ExpressionBody == nil {
                    let writesMember = SymbolEqualityComparer.Default.Equals(
                        accessedProperty.OriginalDefinition,
                        member
                    ) ||
                        SymbolEqualityComparer.Default.Equals(
                        accessedProperty.OriginalDefinition,
                        setterBackedProperty?.OriginalDefinition
                    )
                    return if writesMember && canonical.MethodKind == MethodKind.PropertySet {
                        1
                    } else {
                        0
                    }
                }
                using let modelScope = this.context.UseSemanticModelForSymbol(accessorDecl.SyntaxTree, canonical)
                if modelScope == nil {
                    return -1
                }
                var graph ControlFlowGraph? = nil
                try {
                    graph = this.CreateControlFlowGraph(accessorDecl)
                } catch (ArgumentException) {
                    graph = nil
                }
                if graph == nil {
                    return -1
                }
                let valueParameter = if canonical.MethodKind == MethodKind.PropertySet &&
                    !canonical.Parameters.IsEmpty {
                    canonical.Parameters[canonical.Parameters.Length - 1]
                } else {
                    default(IParameterSymbol?)
                }
                let accessorModel = this.context.SemanticModel
                if this.ControlFlowGraphDefinitelyAssignsMemberNonNull(
                    graph,
                    member,
                    state,
                    accessorModel,
                    setterBackedProperty: setterBackedProperty,
                    nonNullParameter: valueParameter,
                    checkReadsBeforeInit: true
                ) {
                    return 1
                }
                return if this.ControlFlowGraphDefinitelyAssignsMemberNonNull(
                    graph,
                    member,
                    state,
                    accessorModel,
                    setterBackedProperty: setterBackedProperty,
                    nonNullParameter: valueParameter,
                    checkReadsBeforeInit: true,
                    requireExit: false
                ) {
                    0
                } else {
                    -1
                }
            }
            return -1
        }

        // Issue #5964: static initializers run before a later initializer and before the static
        // constructor body. One that can read a static member before it is set observes its default.
        // The order between partial declarations in different files is not known.
        private func EarlierStaticInitializersMayExposeMember(
            member ISymbol,
            setterBackedProperty IPropertySymbol?,
            declaration SyntaxNode?
        ) bool {
            let ownType = member.ContainingType?.OriginalDefinition
            if ownType == nil {
                return false
            }
            let visiting = HashSet[ISymbol](SymbolEqualityComparer.Default)
            for typeMember in ownType.GetMembers() {
                if typeMember.IsStatic && !SymbolEqualityComparer.Default.Equals(typeMember, member) &&
                    this.MemberInitializerMayExposeMember(
                    typeMember,
                    member,
                    setterBackedProperty,
                    visiting,
                    declaration
                ) {
                    return true
                }
            }
            return false
        }

        // Issue #5964: the first use of another source type can run its static initializers and
        // static constructor. That code can read a static member of the type under analysis.
        private func TypeInitializerMayExposeMember(
            type INamedTypeSymbol,
            member ISymbol,
            setterBackedProperty IPropertySymbol?,
            visiting HashSet[ISymbol]
        ) bool {
            let canonical = type.OriginalDefinition
            if SymbolEqualityComparer.Default.Equals(canonical, member.ContainingType?.OriginalDefinition) {
                // Another closed construction of the member's own type has separate static storage, and
                // its initializer can read this construction's member before it is set.
                return !SymbolEqualityComparer.Default.Equals(type, member.ContainingType)
            }
            if canonical.DeclaringSyntaxReferences.IsDefaultOrEmpty || !visiting.Add(canonical) {
                return false
            }
            for typeMember in canonical.GetMembers() {
                if !typeMember.IsStatic {
                    continue
                }
                if typeMember is IMethodSymbol{MethodKind: MethodKind.StaticConstructor} typeCtor {
                    if !typeCtor.IsImplicitlyDeclared && this.MethodMayExposeMemberBeforeInit(
                        typeCtor,
                        member,
                        setterBackedProperty,
                        visiting
                    ) {
                        return true
                    }
                    continue
                }
                if this.MemberInitializerMayExposeMember(typeMember, member, setterBackedProperty, visiting) {
                    return true
                }
            }
            return false
        }

        // Issue #5964: reports whether the field or property initializer of `owner` can read `member`.
        // With `before`, only initializers that run before that declaration count.
        private func MemberInitializerMayExposeMember(
            owner ISymbol,
            member ISymbol,
            setterBackedProperty IPropertySymbol?,
            visiting HashSet[ISymbol],
            before SyntaxNode? = nil
        ) bool {
            if owner is not(IFieldSymbol or IPropertySymbol) {
                return false
            }
            for reference in owner.DeclaringSyntaxReferences {
                if before != nil &&
                    reference.SyntaxTree == before.SyntaxTree &&
                    reference.Span.Start >= before.SpanStart {
                    continue
                }
                let value = switch reference.GetSyntax() {
                    case declarator is VariableDeclaratorSyntax: declarator.Initializer?.Value
                    case property is PropertyDeclarationSyntax: property.Initializer?.Value
                    default: default(ExpressionSyntax?)
                }
                if value == nil {
                    continue
                }
                using let modelScope = this.context.UseSemanticModelForSymbol(value.SyntaxTree, owner)
                if modelScope == nil || this.context.SemanticModel.GetOperation(value) is not{} valueOp {
                    return true
                }
                this.OperationTransfersMemberState(
                    valueOp,
                    false,
                    member,
                    setterBackedProperty,
                    nil,
                    visiting,
                    true,
                    nil,
                    nil,
                    out var exposed
                )
                if exposed {
                    return true
                }
            }
            return false
        }

        private func TransferEnvelopeFinallyRegion(
            graph ControlFlowGraph,
            region ControlFlowRegion,
            start bool,
            transferBlock Func[BasicBlock, bool, bool],
            branchState Func[BasicBlock, bool, ControlFlowBranch, bool],
            onConvergedBlock Action[BasicBlock, bool]? = nil
        ) bool {
            let first = region.FirstBlockOrdinal
            let last = region.LastBlockOrdinal
            let reachable = [graph.Blocks.Length]bool
            let incoming = Enumerable.Repeat(true, graph.Blocks.Length).ToArray()
            reachable[first] = true
            incoming[first] = start
            var exceptionalEntry = start
            for var ordinal = first; ordinal <= last; ordinal++ {
                exceptionalEntry &= transferBlock(graph.Blocks[ordinal], true)
            }
            let regions = Stack[ControlFlowRegion]()
            regions.Push(region)
            while regions.Count != 0 {
                let nested = regions.Pop()
                if nested.Kind == ControlFlowRegionKind.Catch || nested.Kind == ControlFlowRegionKind.FilterAndHandler {
                    reachable[nested.FirstBlockOrdinal] = true
                    incoming[nested.FirstBlockOrdinal] = exceptionalEntry
                }
                for child in nested.NestedRegions {
                    regions.Push(child)
                }
            }
            let TransferBranch = (branch ControlFlowBranch, value bool) -> {
                var result = value
                for nested in branch.FinallyRegions {
                    if nested.FirstBlockOrdinal >= first &&
                        nested.LastBlockOrdinal <= last &&
                        (nested.FirstBlockOrdinal != first || nested.LastBlockOrdinal != last) {
                        result = this.TransferEnvelopeFinallyRegion(graph, nested, result, transferBlock, branchState)
                    }
                }
                return result
            }
            let Branches = (block BasicBlock) -> []ControlFlowBranch? {
                block.FallThroughSuccessor,
                block.ConditionalSuccessor
            }
            var changed = true
            while changed {
                changed = false
                for var ordinal = first; ordinal <= last; ordinal++ {
                    if !reachable[ordinal] {
                        continue
                    }
                    let block = graph.Blocks[ordinal]
                    for branch in Branches(block) {
                        if branch == nil || branch.Destination == nil {
                            continue
                        }
                        let destination = branch.Destination.Ordinal
                        if destination < first || destination > last {
                            continue
                        }
                        let value = TransferBranch(branch, branchState(block, incoming[ordinal], branch))
                        if !reachable[destination] {
                            reachable[destination] = true
                            incoming[destination] = value
                            changed = true
                        } else if incoming[destination] && !value {
                            incoming[destination] = false
                            changed = true
                        }
                    }
                }
            }
            // Visit every reachable block before the exit state is known, so that
            // exposure checks see each converged incoming state (#5964).
            var exitAssigned = true
            for var ordinal = first; ordinal <= last; ordinal++ {
                if !reachable[ordinal] {
                    continue
                }
                let block = graph.Blocks[ordinal]
                if onConvergedBlock != nil {
                    onConvergedBlock(block, incoming[ordinal])
                }
                for branch in Branches(block) {
                    if branch == nil {
                        continue
                    }
                    let outgoing = branchState(block, incoming[ordinal], branch)
                    if onConvergedBlock != nil {
                        var nestedVal = outgoing
                        for nested in branch.FinallyRegions {
                            if nested.FirstBlockOrdinal >= first &&
                                nested.LastBlockOrdinal <= last &&
                                (nested.FirstBlockOrdinal != first || nested.LastBlockOrdinal != last) {
                                nestedVal = this.TransferEnvelopeFinallyRegion(
                                    graph,
                                    nested,
                                    nestedVal,
                                    transferBlock,
                                    branchState,
                                    onConvergedBlock
                                )
                            }
                        }
                    }
                    if branch.Semantics == ControlFlowBranchSemantics.Throw ||
                        branch.Semantics == ControlFlowBranchSemantics.Rethrow ||
                        branch.Semantics == ControlFlowBranchSemantics.ProgramTermination {
                        continue
                    }
                    let destination = branch.Destination?.Ordinal
                    if (destination == nil || destination < first || destination > last) &&
                        !TransferBranch(branch, outgoing) {
                        exitAssigned = false
                    }
                }
            }
            return exitAssigned
        }

        private func ClassifyOwnMemberDeconstruction(
            targetOp IOperation,
            valueOp IOperation?,
            member ISymbol,
            state EnvelopeQueryState,
            model SemanticModel
        ) int32 {
            var currentTarget = targetOp
            while currentTarget is IConversionOperation conv && conv.OperatorMethod == nil && !conv.IsTryCast {
                currentTarget = conv.Operand
            }
            if currentTarget is not ITupleOperation targetTuple {
                if !this.DeconstructionElementMatchesSymbol(currentTarget, member, ownReceiverOnly: true) {
                    return 0
                }
                let savedCutoff = state.CutoffDepth
                state.CutoffDepth = int32.MaxValue
                let rhsMayBeNull = this.EvaluateDeconstructionValueForTarget(currentTarget, valueOp, model, state)
                let rhsCutoff = state.CutoffDepth
                state.CutoffDepth = Math.Min(savedCutoff, rhsCutoff)
                return if !rhsMayBeNull && rhsCutoff == int32.MaxValue {
                    1
                } else {
                    -1
                }
            }
            var unwrappedValue = valueOp
            while unwrappedValue is IConversionOperation conv && conv.OperatorMethod == nil && !conv.IsTryCast {
                unwrappedValue = conv.Operand
            }
            var result int32 = 0
            if unwrappedValue is ITupleOperation valueTuple &&
                valueTuple.Elements.Length == targetTuple.Elements.Length {
                for var i = 0; i < targetTuple.Elements.Length; i++ {
                    let elemClass = this.ClassifyOwnMemberDeconstruction(
                        targetTuple.Elements[i],
                        valueTuple.Elements[i],
                        member,
                        state,
                        model
                    )
                    if elemClass < 0 {
                        return -1
                    }
                    if elemClass > 0 {
                        result = 1
                    }
                }
                return result
            }
            for elem in targetTuple.Elements {
                let elemClass = this.ClassifyOwnMemberDeconstruction(elem, nil, member, state, model)
                if elemClass < 0 {
                    return -1
                }
            }
            return 0
        }
    }
}
