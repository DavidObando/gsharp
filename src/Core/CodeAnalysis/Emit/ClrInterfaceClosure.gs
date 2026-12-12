// <copyright file="ClrInterfaceClosure.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// The imported CLR interfaces a G# type's metadata lists: every declared CLR
/// interface followed by its transitive base interfaces, as csc emits them
/// (issue #4601). It is the single source for both the type's
/// `InterfaceImpl` rows and the `MethodImpl` rows of the
/// interfaces' static-virtual slots (issue #4614), so the two can never
/// disagree about which interfaces the type implements.
/// @remarks Each interface is keyed on its emitted metadata identity, so it appears
/// once and two distinct interfaces are never conflated. Concrete interfaces
/// use the assembly-qualified comparer the emitter's own TypeRef/TypeSpec
/// token caches use (a same-named interface from another assembly is a
/// different interface). Symbolic generic ones (`IList[Shape]`,
/// `IList[T]`) use the bytes of their TypeSpec signature (a display name
/// would conflate `Shape` with `Outer.Shape`).
internal class ClrInterfaceClosure {
    private let signatures SignatureEncoder?
    private let concreteKeys HashSet[Type] = HashSet[Type](TypeIdentityComparer.Instance)
    private let symbolicKeys HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let entries List[(Symbolic TypeSymbol?, Concrete Type?, AnnotationType TypeSymbol?)] = List[
        (Symbolic TypeSymbol?, Concrete Type?, AnnotationType TypeSymbol?)
    ]()
    private let symbolEntries List[TypeSymbol] = List[TypeSymbol]()

    private init(signatures SignatureEncoder?) {
        this.signatures = signatures
    }

    /// Gets the interfaces in emission order. Exactly one of each entry's two
    /// positions is set: `Symbolic` for a generic interface closed over
    /// G# types (emitted through its symbolic TypeSpec), `Concrete`
    /// otherwise.
    prop Entries IReadOnlyList[(Symbolic TypeSymbol?, Concrete Type?, AnnotationType TypeSymbol?)] -> this.entries

    /// Gets the handle-backed interface symbols in deterministic emission order
    /// when built via (cref:BuildFromSymbols) (ADR-0209 PR 5).
    prop SymbolEntries IReadOnlyList[TypeSymbol] -> this.symbolEntries

    /// Adds a concrete interface unless it is already present.
    /// @param iface The interface.
    /// @param annotationType The symbolic interface carrying nullability annotations, if any.
    /// @returns `true` when it was added.
    func TryAddConcrete(iface Type, annotationType TypeSymbol? = nil) bool {
        if !this.concreteKeys.Add(iface) {
            return false
        }
        this.entries.Add((nil, iface, annotationType))
        return true
    }

    /// Adds a symbolic generic interface unless one with the same TypeSpec
    /// signature is already present.
    /// @param iface The interface.
    /// @returns `true` when it was added.
    func TryAddSymbolic(iface TypeSymbol) bool {
        let signature = BlobBuilder()
        this.signatures!!.EncodeTypeSymbol(BlobEncoder(signature).TypeSpecificationSignature(), iface)
        if !this.symbolicKeys.Add(Convert.ToBase64String(signature.ToArray())) {
            return false
        }
        this.entries.Add((iface, nil, iface))
        return true
    }

    /// Adds a handle-backed interface symbol unless an interface with the same
    /// emitted metadata identity is already present (ADR-0209 PR 5).
    func TryAddMetadataInterface(
        set ReferenceImageSet,
        iface TypeSymbol,
        symbolEmitter MetadataSymbolEmitter? = nil,
        context CompilationImportContext? = nil
    ) bool {
        if MetadataTypeKeys.ContainsMissing(iface) {
            return false
        }
        let structural = MetadataAssignability.UnwrapStructural(set, iface)
        if !MetadataAssignability.IsInterfaceType(structural) {
            return false
        }
        if symbolEmitter != nil {
            let signature = BlobBuilder()
            symbolEmitter.EncodeType(BlobEncoder(signature).TypeSpecificationSignature(), structural, applyRemaps: true)
            if !this.symbolicKeys.Add(Convert.ToBase64String(signature.ToArray())) {
                return false
            }
        } else {
            for existing in this.symbolEntries {
                if MetadataAssignability.AreStructurallyEqual(set, existing, structural, context) {
                    return false
                }
            }
        }
        this.symbolEntries.Add(iface)
        return true
    }

    private func AddSingle(iface TypeSymbol) bool {
        if MemberLookup.TryGetSymbolicClrGenericInterface(iface, out _, out _) {
            return this.TryAddSymbolic(iface)
        }
        if iface.ClrType is Type clrIface {
            return this.TryAddConcrete(clrIface, iface)
        }
        return false
    }

    shared {
        /// Builds the closure of [`type`](paramref)'s declared CLR
        /// interfaces.
        /// @param type The G# type being emitted.
        /// @param signatures The emitter's signature encoder (symbolic keys).
        /// @returns The closure.
        func Build(type StructSymbol, signatures SignatureEncoder) ClrInterfaceClosure {
            let closure = ClrInterfaceClosure(signatures)
            if type.ImplementedClrInterfaces.IsDefaultOrEmpty {
                return closure
            }
            let pending = Queue[TypeSymbol]()
            for declared in type.ImplementedClrInterfaces {
                if declared != nil && closure.AddSingle(declared) {
                    pending.Enqueue(declared)
                }
            }
            while pending.Count > 0 {
                let current = pending.Dequeue()
                for rel in MemberLookup.GetClrRelationshipTypeSymbols(current) {
                    if rel.ClrType is {IsInterface: true} && closure.AddSingle(rel) {
                        pending.Enqueue(rel)
                    }
                }
            }
            return closure
        }

        /// Builds the transitive closure of handle-backed CLR interface symbols in deterministic
        /// breadth-first metadata table order without touching `Type.GetInterfaces()` or
        /// `MakeGenericType` (ADR-0209 PR 5, Q5).
        func BuildFromSymbols(
            set ReferenceImageSet,
            declaredInterfaces System.Collections.Immutable.ImmutableArray[TypeSymbol],
            symbolEmitter MetadataSymbolEmitter? = nil,
            context CompilationImportContext? = nil
        ) ClrInterfaceClosure {
            let closure = ClrInterfaceClosure(nil)
            if declaredInterfaces.IsDefaultOrEmpty {
                return closure
            }
            let pending = Queue[TypeSymbol]()
            for declared in declaredInterfaces {
                if declared != nil && closure.TryAddMetadataInterface(set, declared, symbolEmitter, context) {
                    pending.Enqueue(declared)
                }
            }
            while pending.Count > 0 {
                let current = MetadataAssignability.UnwrapStructural(set, pending.Dequeue())
                if current is MetadataTypeSymbol mdIface {
                    for direct in mdIface.Interfaces {
                        if closure.TryAddMetadataInterface(set, direct, symbolEmitter, context) {
                            pending.Enqueue(direct)
                        }
                    }
                } else if current is ConstructedMetadataTypeSymbol constructedIface {
                    let typeMap = MetadataTypeMap.ForType(constructedIface.Definition, constructedIface.TypeArguments)
                    for direct in constructedIface.Definition.Interfaces {
                        let substituted = MetadataTypeSubstitution.Substitute(set, direct, typeMap, context)
                        if closure.TryAddMetadataInterface(set, substituted, symbolEmitter, context) {
                            pending.Enqueue(substituted)
                        }
                    }
                } else {
                    for transitive in MetadataAssignability.GetAllInterfaces(set, current, context) {
                        if closure.TryAddMetadataInterface(set, transitive, symbolEmitter, context) {
                            pending.Enqueue(transitive)
                        }
                    }
                }
            }
            return closure
        }
    }
}
