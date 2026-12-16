// <copyright file="ManagedReferenceArrayNullableState.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import Cs2Gs.CodeModel.Ast
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable

internal class ManagedReferenceArrayNullableState {
    init(overlayEpoch OverlayEpochCounter? = nil) {
        let epoch = overlayEpoch ?? OverlayEpochCounter()
        ManagedReferenceArrayProjectedCompositeType = EpochTrackedDictionary[ExpressionSyntax, ITypeSymbol?](
            epoch,
            ReferenceEqualityComparer.Instance
        )
        MappedArrayElementByElementType = Dictionary[ITypeSymbol, GTypeReference?](
            SymbolEqualityComparer.IncludeNullability
        )
        ManagedReferenceArrayProjectedMethodByCall = EpochTrackedDictionary[ExpressionSyntax, IMethodSymbol?](
            epoch,
            ReferenceEqualityComparer.Instance
        )
        MethodProjectionEligibility = Dictionary[IMethodSymbol, bool](SymbolEqualityComparer.Default)
        ManagedReferenceArrayProjectedLocalType = EpochTrackedDictionary[ILocalSymbol, ITypeSymbol?](
            epoch,
            SymbolEqualityComparer.Default
        )
        ProjectedBaseTypesInProgress = HashSet[INamedTypeSymbol](SymbolEqualityComparer.Default)
    }

    // Effective type of conditional/switch expressions whose arms carry
    // managed-reference projection. Null values cache no common safe type.
    prop ManagedReferenceArrayProjectedCompositeType EpochTrackedDictionary[ExpressionSyntax, ITypeSymbol?] {
        get;
    }

    // Keyed by the Roslyn element type; outer array nullability does not affect
    // CSharpTypeMapper's recursively projected element shape.
    prop MappedArrayElementByElementType Dictionary[ITypeSymbol, GTypeReference?] {
        get;
    }

    // Per-call effective method after managed-array projection. A null value
    // caches that the invocation or construction needs no substitution.
    prop ManagedReferenceArrayProjectedMethodByCall EpochTrackedDictionary[ExpressionSyntax, IMethodSymbol?] {
        get;
    }

    // Per-method cached eligibility for managed-reference array projection (#4572).
    prop MethodProjectionEligibility Dictionary[IMethodSymbol, bool] {
        get;
    }

    // Effective emitted type of a local whose initializer, assignments, or
    // active foreach binding agree on managed-reference projection.
    prop ManagedReferenceArrayProjectedLocalType EpochTrackedDictionary[ILocalSymbol, ITypeSymbol?] {
        get;
    }

    // Source-declared types whose base-type projection is currently being computed.
    prop ProjectedBaseTypesInProgress HashSet[INamedTypeSymbol] {
        get;
    }

    prop ProjectedBaseIndex ProjectedBaseCompilationIndex? {
        get;
        set;
    }

    prop ProjectedMethodQueryCount int32 {
        get;
        set;
    }
}

internal class ProjectedBaseCompilationIndex {
    init() {
        MemberConsumersByCandidate = Dictionary[INamedTypeSymbol, List[(CSharpCompilation, SyntaxNode)]](
            SymbolEqualityComparer.Default
        )
        ConversionsByCandidate = Dictionary[INamedTypeSymbol, List[(CSharpCompilation, ExpressionSyntax)]](
            SymbolEqualityComparer.Default
        )
        DerivedTypesByCandidate = Dictionary[INamedTypeSymbol, List[INamedTypeSymbol]](SymbolEqualityComparer.Default)
        GenericInstantiationsByCandidate = Dictionary[
            INamedTypeSymbol,
            List[(CSharpCompilation, SyntaxTree, ImmutableArray[ITypeParameterSymbol], ImmutableArray[ITypeSymbol])]
        ](SymbolEqualityComparer.Default)
        ReplacementsByType = Dictionary[INamedTypeSymbol, IReadOnlyDictionary[ITypeParameterSymbol, ITypeSymbol]?](
            SymbolEqualityComparer.Default
        )
        IndexedCompilations = Array.Empty[Compilation]()
    }

    prop MemberConsumersByCandidate Dictionary[INamedTypeSymbol, List[(CSharpCompilation, SyntaxNode)]] {
        get;
    }

    prop ConversionsByCandidate Dictionary[INamedTypeSymbol, List[(CSharpCompilation, ExpressionSyntax)]] {
        get;
    }

    prop DerivedTypesByCandidate Dictionary[INamedTypeSymbol, List[INamedTypeSymbol]] {
        get;
    }

    prop GenericInstantiationsByCandidate Dictionary[
        INamedTypeSymbol,
        List[(CSharpCompilation, SyntaxTree, ImmutableArray[ITypeParameterSymbol], ImmutableArray[ITypeSymbol])]
    ] {
        get;
    }

    prop ReplacementsByType Dictionary[INamedTypeSymbol, IReadOnlyDictionary[ITypeParameterSymbol, ITypeSymbol]?] {
        get;
    }

    prop IsIndexed bool {
        get;
        set;
    }

    prop IndexedCompilations IReadOnlyList[Compilation] {
        get;
        set;
    }

    shared {
        private let ByCompilation System
            .Runtime
            .CompilerServices
            .ConditionalWeakTable[object, ProjectedBaseCompilationIndex] = System
            .Runtime
            .CompilerServices
            .ConditionalWeakTable[object, ProjectedBaseCompilationIndex]()

        internal func For(graph object) ProjectedBaseCompilationIndex ->
        if ByCompilation.TryGetValue(graph, out var index) {
            index
        } else {
            ProjectedBaseCompilationIndex()
        }

        internal func Publish(graph object, index ProjectedBaseCompilationIndex) {
            ByCompilation.GetValue(graph, (key object) -> index)
        }
    }
}

internal class NullableTypeSymbolSlots {
    private let values[]NullableTypeSymbolSlot = System.Array.Empty[NullableTypeSymbolSlot]()

    init(length int32) {
        this.values = [length]NullableTypeSymbolSlot
    }

    prop Length int32 -> this.values.Length

    prop HasAnyValue bool {
        get {
            for slot in this.values {
                if slot != nil {
                    return true
                }
            }
            return false
        }
    }

    func HasValue(index int32) bool -> this.values[index] != nil

    func GetValue(index int32) ITypeSymbol {
        let slot NullableTypeSymbolSlot? = this.values[index]
        if slot == nil {
            throw InvalidOperationException("The nullable type-symbol slot is empty.")
        }
        return slot.Value
    }

    func SetValue(index int32, value ITypeSymbol) -> this.values[index] = NullableTypeSymbolSlot(value)

    private class NullableTypeSymbolSlot {
        init(value ITypeSymbol) {
            this.Value = value
        }

        prop Value ITypeSymbol {
            get;
        }
    }
}
